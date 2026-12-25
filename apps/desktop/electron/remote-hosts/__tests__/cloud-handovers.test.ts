import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { cloudScopedId, parseCloudScopedId } from "../../../src/renderer/platform/bridge/cloud-workspace-key";
import { cloudSessionId, parseCloudSessionId } from "../../../shared/cloud-session-id";
import { HANDOVER_RESULTS } from "../../../shared/agent-handover";
import { CloudHandovers } from "../cloud-handovers";
import type { MachineRequest } from "../device-registration";

const HERE = randomUUID(), ME = { computer: HERE }, ORG = randomUUID(), OTHER = randomUUID(), WORKSPACE = randomUUID(), CHAT = randomUUID(), WEB = `${ORG}/${randomUUID()}`, chat = { at: "computer" as const, computerId: randomUUID(), workspaceId: "ws", chatId: "lead" };
const work: AgentHandover = { version: 1, handoverId: CHAT, sentBy: "agent", startedBy: { accountId: randomUUID(), name: null, chat }, from: { chat, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
  to: { kind: "new-chat", at: { at: "cloud" }, projectId: WEB, workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Go" };
const begun = { state: "queued", organizationId: ORG, workspaceId: WORKSPACE, chatId: CHAT }, asks = { state: "ask", organization: { id: ORG, name: "Acme", personal: false } };
const organizations = [{ id: ORG, name: "Acme", personal: false, agents: ["claude"], projects: [{ projectId: WEB, name: "web" }] }];
const ok = (data: unknown) => ({ status: 200, data }), says = (status: number, message: string) => ({ status, data: { error: { code: "x", message } } }), lost = () => { throw new Error("socket"); };
function cloud(...answers: (object | (() => never))[]) {
  const request = vi.fn(async (_method: string, path: string) => {
    if (path.endsWith("/places")) return ok({ organizations });
    const next = answers.length > 1 ? answers.shift()! : answers[0]!;
    return typeof next === "function" ? next() : next;
  });
  const asked = () => request.mock.calls.filter(([method]) => method === "POST").map(call => (call as unknown as [string, string, { agreed: boolean }])[2].agreed);
  return { request, asked, place: new CloudHandovers(request as unknown as MachineRequest) };
}
afterEach(() => vi.useRealTimers());

describe("Cloud as a place for an agent's work", () => {
  it("names the project and whose it is before the person is asked", async () => {
    const { place, asked } = cloud(ok(asks)), sent = await place.deliver(work, false);
    expect([HANDOVER_RESULTS.send.parse(sent), asked()]).toEqual([{ state: "ask", computer: "Cloud", repository: "web", owner: "Acme" }, [false]]);
    // The person's own needs no name on the card.
    expect(await cloud(ok({ ...asks, organization: { ...asks.organization, name: "Priya", personal: true } })).place.deliver(work, false)).toEqual({ state: "ask", computer: "Cloud", repository: "web" });
    expect(HANDOVER_RESULTS.send.parse(await cloud(ok(begun)).place.deliver(work, true))).toEqual({ ...begun, computer: "Cloud" });
  });

  it("passes a refusal on in the server's words, and says that an older server can't", async () => {
    const refused = async (answer: object) => (await cloud(answer).place.deliver(work, false)) as { message?: string };
    expect(await refused(ok({ state: "refused", reason: "busy" }))).toEqual({ state: "refused", reason: "busy" });
    expect((await refused(says(403, "Creating a cloud workspace requires Pro"))).message).toBe("Creating a cloud workspace requires Pro");
    expect((await refused(says(409, "Connect your claude account"))).message).toBe("Connect your claude account");
    expect((await refused(says(404, "Not found"))).message).toBe("Cloud can't take work from agents yet.");
    expect((await refused(says(404, "Organization not found"))).message).toBe("Organization not found");
  });

  it("names the computer that asks and its organization in every question, and says when Cloud doesn't have it", async () => {
    const { place, request } = cloud(ok(asks)), at = { workspaceId: WORKSPACE, chatId: CHAT };
    request.mockImplementation(async (method: string, path: string) => path.includes("/places") ? ok({ organizations }) : path.includes("/stop") ? ok({ result: "ended" }) : path.includes("/messages") ? ok({ data: [], hasMore: false }) : method === "GET" ? ok({ state: "idle", revision: "1" }) : ok(asks));
    await place.row({ organization: ORG }); await place.deliver(work, false, { organization: ORG }); await place.read(at, true, { organization: ORG, computer: HERE }, { known: "working", after: "a b" }); await place.stop(CHAT, { organization: ORG, computer: HERE });
    const root = "/v1/cloud-v2/agent-handovers";
    expect(request.mock.calls.map(([method, path]) => `${method} ${path.replace(root, "")}`)).toEqual([`GET /places?organization=${ORG}`, "POST ", `GET /places?organization=${ORG}`,
      `GET /chats/${WORKSPACE}/${CHAT}?known=working&organization=${ORG}&computer=${HERE}`, `GET /chats/${WORKSPACE}/${CHAT}/messages?limit=100&after=a+b&organization=${ORG}&computer=${HERE}`, `POST /${CHAT}/stop?organization=${ORG}&computer=${HERE}`]);
    expect((request.mock.calls[1] as unknown[])[2]).toEqual({ handover: work, agreed: false, organization: ORG });
    for (const [answer, gone] of [[says(404, "That work isn't here."), true], [says(403, "No"), false], [says(404, "Not found"), false], [{ status: 404, data: null }, false]] as const) {
      await expect(cloud(answer).place.read(at, false, ME)).rejects.toMatchObject({ gone }); await expect(cloud(answer).place.stop(CHAT, ME)).rejects.toMatchObject({ gone });
    }
  });

  it("never sends the yes twice, and finds out what became of it", async () => {
    vi.useFakeTimers();
    const sent = async (agreed: boolean, ...answers: Parameters<typeof cloud>) => { const { place, asked } = cloud(...answers), answer = place.deliver(work, agreed); await vi.advanceTimersByTimeAsync(300_000); return [await answer, asked().filter(Boolean).length] as const; };
    // The answer was lost, and it had begun: also when that takes a while there.
    expect(await sent(true, lost, ok(begun))).toEqual([{ ...begun, computer: "Cloud" }, 1]);
    expect(await sent(true, says(502, "Bad gateway"), ok(asks), lost, ok(begun))).toEqual([{ ...begun, computer: "Cloud" }, 1]);
    // It can't be told: then nobody says that it didn't start.
    for (const after of [ok(asks), lost, says(503, "Unavailable"), ok({ state: "refused", reason: "busy" })]) expect(await sent(true, lost, after)).toEqual([{ state: "unknown" }, 1]);
    // Without a yes nothing can have begun.
    expect(await sent(false, lost)).toEqual([{ state: "failed", message: "Cloud didn't answer. Nothing was started there." }, 0]);
    expect((await sent(false, lost, ok(asks)))[0]).toMatchObject({ state: "ask" });
    expect(await sent(true, ok({ odd: 1 }))).toEqual([{ state: "unknown" }, 1]);
  });

  it("lets work of this Mac's own chats begin without a question, and never says that nothing started when the answer was lost", async () => {
    vi.useFakeTimers();
    const sent = async (terms: object, agreed: boolean, ...answers: Parameters<typeof cloud>) => { const { place, request } = cloud(...answers), answer = place.deliver(work, agreed, terms); await vi.advanceTimersByTimeAsync(300_000);
      return [await answer, request.mock.calls.filter(([method]) => method === "POST").map(([, path]) => path.split("agent-handovers")[1])]; };
    expect(await sent({ own: true }, false, ok(begun))).toEqual([{ ...begun, computer: "Cloud" }, ["?begin=1"]]);
    expect(await sent({ own: true }, false, ok({ ...asks, always: "web" }))).toMatchObject([{ state: "ask", repository: "web", always: "web" }, ["?begin=1"]]);
    // Looked up by its number, without anything that could begin it.
    expect(await sent({ own: true }, false, lost, ok(begun))).toEqual([{ ...begun, computer: "Cloud" }, ["?begin=1", ""]]);
    expect(await sent({ own: true }, false, lost, ok(asks))).toMatchObject([{ state: "ask" }, ["?begin=1", ""]]);
    expect((await sent({ own: true }, false, lost))[0]).toEqual({ state: "unknown" });
    expect((await sent({ own: true }, false, ok({ odd: 1 })))[0]).toEqual({ state: "unknown" });
    expect(await sent({ own: true, always: true }, true, ok(begun))).toEqual([{ ...begun, computer: "Cloud" }, ["?always=1"]]);
    // What the app only carries asks each time, and its card offers no more.
    expect(await sent({ organization: null }, false, ok({ ...asks, always: "web" }))).toEqual([{ state: "ask", computer: "Cloud", repository: "web", owner: "Acme" }, [""]]);
  });

  it("says that nothing would ask only where every project was chosen, and only to this Mac's own chats", async () => {
    const row = async (always: boolean[], terms: object) => { const { place, request } = cloud(); request.mockResolvedValue(ok({ organizations: [{ id: ORG, name: "Acme", personal: false, agents: ["claude"], projects: always.map((chosen, n) => ({ projectId: `${ORG}/${n}`, name: `p${n}`, always: chosen })) }] }) as never); return (await place.row(terms))?.takesWork; };
    expect([await row([true, true], { own: true }), await row([true, false], { own: true }), await row([true], {}), await row([true], { organization: ORG }), await row([], { own: true })]).toEqual(["yes", "asks", "asks", "asks", "no"]);
  });

  it("is a place only where the person may start work, and tells two owners' projects apart", async () => {
    const { place, request } = cloud();
    expect(HANDOVER_RESULTS.computers.parse([await place.row()])).toEqual([{ computer: "cloud", name: "Cloud", online: true, takesWork: "asks", agents: ["claude"], repositories: [{ repository: WEB, name: "web", newWorkspaces: true }], note: expect.stringContaining("what is on GitHub") }]);
    request.mockResolvedValueOnce(ok({ organizations: [...organizations, { id: OTHER, name: "Priya", personal: true, agents: ["codex"], projects: [{ projectId: `${OTHER}/p`, name: "web" }] }] }));
    expect(await place.row()).toMatchObject({ agents: ["claude", "codex"], repositories: [{ name: "web (Acme)" }, { name: "web (Priya)" }] });
    for (const none of [ok({ organizations: [] }), says(404, "Not found"), says(403, "Your account can't connect computers yet.")]) { request.mockResolvedValueOnce(none as never); expect(await place.row()).toBeNull(); }
    // Nothing can start without a project or a sign-in. Not being able to ask is no answer.
    for (const change of [{ projects: [] }, { agents: [] }]) { request.mockResolvedValueOnce(ok({ organizations: [{ ...organizations[0], ...change }] })); expect(await place.row()).toMatchObject({ takesWork: "no" }); }
    for (const none of [says(503, "Unavailable"), ok({ odd: 1 })]) { request.mockResolvedValueOnce(none as never); await expect(place.row()).rejects.toThrow(); }
  });

  it("hears from both answers when Zeros switches off that chats go on by themselves, and takes nothing else for it", async () => {
    const said: boolean[] = [], at = { workspaceId: randomUUID(), chatId: "chat" }, state = { state: "idle", revision: "1" }, answers: object[] = [];
    const place = new CloudHandovers((async () => ({ status: 200, data: answers.shift() })) as unknown as MachineRequest, on => { said.push(on); });
    const read = async (more: object) => { answers.push({ ...state, ...more }); return place.read(at, false, ME); }, row = async (more: object) => { answers.push({ organizations: [], ...more }); return place.row(); };
    expect(HANDOVER_RESULTS.read.parse(await read({ results: false }))).toEqual({ ...state, results: false, messages: [] });
    await read({}); await row({ results: false }); await row({}); await read({ results: "later" });
    expect(said).toEqual([false, true, false, true, true]);
    const lost = new CloudHandovers((async () => ({ status: 404, data: null })) as unknown as MachineRequest, on => { said.push(on); });
    expect(await lost.row()).toBeNull(); await expect(lost.read(at, false, ME)).rejects.toThrow();
    expect(said).toHaveLength(5);
  });

  it("reads the state it doesn't know yet, and only the words of both sides after the last one it has", async () => {
    const text = (id: string, role: string) => ({ id, content: { role, text: id }, createdAt: "2026-12-24T19:00:00.000Z" }), at = { workspaceId: WORKSPACE, chatId: CHAT };
    expect(HANDOVER_RESULTS.read.parse(await cloud(ok({ state: "idle", revision: "4/idle", endedAt: 5, stopped: true })).place.read(at, false, ME))).toEqual({ state: "idle", revision: "4/idle", endedAt: 5, stopped: true, messages: [] });
    expect(await cloud(ok({ state: "idle", revision: "4/idle", stopped: false })).place.read(at, false, ME)).not.toHaveProperty("stopped", true);
    for (const endedAt of [5, null]) expect(HANDOVER_RESULTS.read.parse(await cloud(ok({ state: "idle", revision: "4/idle", endedAt })).place.read(at, false, ME))).toEqual({ state: "idle", revision: "4/idle", endedAt, messages: [] });
    const held = cloud(ok({ state: "idle", revision: "4/idle" })), stop = new AbortController();
    expect(HANDOVER_RESULTS.read.parse(await held.place.read(at, false, ME, { known: "working", signal: stop.signal }))).toEqual({ state: "idle", revision: "4/idle", messages: [] });
    expect(held.request.mock.calls[0]).toEqual(["GET", `/v1/cloud-v2/agent-handovers/chats/${WORKSPACE}/${CHAT}?known=working&computer=${HERE}`, undefined, { timeoutMs: 40_000, signal: stop.signal }]);
    const read = cloud(ok({ state: "idle", revision: "4/idle" }), ok({ data: [text("b", "user"), { ...text("c", "agent"), content: { tool: 1 } }, text("d", "agent")], offset: 1, hasMore: true }));
    expect(await read.place.read(at, true, ME, { after: "a" })).toMatchObject({ more: true, messages: [{ id: "b", role: "user" }, { id: "d", role: "assistant" }] });
    expect((read.request.mock.calls[1] as unknown[])[1]).toContain("/messages?limit=100&after=a");
    await expect(cloud(says(404, "That work isn't here.")).place.read(at, false, ME)).rejects.toThrow("That work isn't here.");
  });

  it("stops work by its number, and asks again when no answer comes", async () => {
    vi.useFakeTimers();
    const stop = async (...answers: Parameters<typeof cloud>) => { const { place, request } = cloud(...answers), done = place.stop(CHAT, ME).catch((error: Error) => error.message); await vi.advanceTimersByTimeAsync(20_000); return [await done, request.mock.calls.length]; };
    for (const result of ["ended", "person-since", "over"]) expect(await stop(ok({ result }))).toEqual([{ result }, 1]);
    // The first may have ended it without a word of it.
    expect(await stop(lost, says(429, "Too many"), ok({ result: "over" }))).toEqual([{ result: "over" }, 3]);
    expect(await stop(says(404, "That work isn't here."))).toEqual(["That work isn't here.", 1]);
    for (const none of [lost, says(503, "Unavailable")]) expect(await stop(none)).toEqual(["Cloud didn't answer. The work there may still be running.", 3]);
  });

  it("asks again when too many ask at once, and never takes that for an end", async () => {
    vi.useFakeTimers();
    const full = { status: 429, data: { error: { code: "prompt_polls_full", message: "Too many delivery polls" } } }, at = { workspaceId: WORKSPACE, chatId: CHAT };
    const soon = cloud(full, full, ok({ state: "idle", revision: "4/idle" })), first = soon.place.read(at, false, ME, { known: "working" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect([await first, soon.request.mock.calls.length]).toEqual([{ state: "idle", revision: "4/idle", messages: [] }, 3]);
    const long = cloud(full), waits = long.place.read(at, false, ME, { known: "working" }), asks = long.place.read(at, false, ME).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([await waits, await asks]).toEqual([{ state: "working", revision: "", messages: [] }, "Cloud is busy right now. Ask again in a few seconds."]);
    const stop = new AbortController(), over = cloud(full).place.read(at, false, ME, { known: "working", signal: stop.signal }).catch(() => "ended");
    await vi.advanceTimersByTimeAsync(100); stop.abort();
    expect(await over).toBe("ended");
  });

  it("names a chat as the app's windows do", () => {
    const at = { organizationId: ORG, workspaceId: WORKSPACE }, id = cloudSessionId({ ...at, chatId: CHAT });
    expect([id, parseCloudScopedId(id)]).toEqual([cloudScopedId(at, CHAT), { ...at, id: CHAT }]);
    expect(parseCloudSessionId(cloudScopedId(at, "a:b/c"))).toEqual({ ...at, chatId: "a:b/c" });
    for (const other of ["cloud:x:y:z", `cloud:${ORG}:${WORKSPACE}:`, `remote:${ORG}:${WORKSPACE}:a`, "cloud", `cloud:${ORG}:${WORKSPACE}:%`]) expect(parseCloudSessionId(other)).toBeNull();
  });
});
