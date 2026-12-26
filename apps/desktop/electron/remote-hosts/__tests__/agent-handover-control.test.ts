import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentHandoverSchema, type AgentHandover } from "@zeros/protocol/agent-handover";
import { HANDOVER_RESULTS, handoverFrom, type AgentHandoverDraft, type HandoverChat, type HandoverComputer, type HandoverSent, type HandoverStopped } from "../../../shared/agent-handover";
import { AgentHandoverControl, type HandoverHosts, handoverAlways } from "../agent-handover-control";

const ACCOUNT = randomUUID(), THIS = randomUUID(), HOST = randomUUID(), AWAY = randomUUID(), WORKSPACE = randomUUID(), CHAT = randomUUID(), ORGANIZATION = randomUUID();
const draft = (change: Partial<AgentHandoverDraft> = {}): AgentHandoverDraft => ({
  handoverId: randomUUID(), lead: { workspaceId: "ws", chatId: "lead" }, from: { workspaceId: "ws", chatId: "middle", title: "Middle", depth: 1, mode: "auto" },
  handOns: 2, personAt: 1, text: "Run the tests",
  to: { kind: "new-chat", at: { at: "computer", computerId: HOST }, projectId: "web", workspace: { kind: "existing", workspaceId: WORKSPACE }, provider: "claude", model: null, effort: null, name: null, mode: "auto" }, ...change });

function setup() {
  let person: { accountId: string; name: string | null } | null = { accountId: ACCOUNT, name: "Priya" };
  const lines: { requestId: string; data?: unknown; refused?: string }[] = [];
  const hosts: HandoverHosts = {
    list: (): ReturnType<HandoverHosts["list"]> => [
      { hostId: HOST, name: "Server", online: true, repositories: { web: ["read", "run-agent", "create-workspace"], docs: ["read"], app: ["read", "run-agent"] }, labels: { web: "website" } },
      { hostId: AWAY, name: "Mac mini", online: false, repositories: { web: ["read", "run-agent"] }, labels: {} },
    ],
    takes: vi.fn(async () => true), carries: vi.fn(async () => true), findsModels: vi.fn(async (): Promise<boolean | null> => true),
    operate: vi.fn(async () => ({ ok: true, result: { state: "ask" } })),
    read: vi.fn(async (_host: string, operation: string) => operation === "agents.list" ? { ok: true, result: { checkedAt: 1, agents: [
      { provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [] },
      { provider: "codex", installed: null, runtime: null, signIn: "signed-out", allowed: true, unavailable: ["signed-out"] }] } } : { ok: false, reason: "not-available" }),
    pending: vi.fn(async () => ({ ok: true, result: { requests: [] } })),
    status: vi.fn(async () => ({ ok: false, reason: "not-connected" })),
  };
  let room = Infinity, entitled = true;
  const cloud = { row: vi.fn(async (): Promise<HandoverComputer | null> => null), deliver: vi.fn(async (): Promise<HandoverSent> => ({ state: "started", organizationId: ORGANIZATION, workspaceId: WORKSPACE, chatId: CHAT, computer: "Cloud" })),
    read: vi.fn(async (): Promise<HandoverChat> => ({ state: "idle", revision: "1", messages: [] })), stop: vi.fn(async (): Promise<HandoverStopped> => ({ result: "person-since" })) }, told: boolean[] = [];
  const control = new AgentHandoverControl({ hosts, cloud, entitled: () => entitled, any: any => { told.push(any); }, person: () => person, computerId: () => THIS, write: line => { if (line.length > room) return false; lines.push(JSON.parse(line)); return true; } });
  const ask = async (request: object) => {
    const requestId = randomUUID(); await control.receive({ type: "handover.request", requestId, ...request });
    return lines.find(line => line.requestId === requestId);
  };
  return { hosts, cloud, told, control, ask, lines, narrow: (length: number) => { room = length; }, signOut: () => { person = null; }, loseRole: () => { entitled = false; }, switchTo: (next: typeof person) => { person = next; } };
}

describe("a stop on another computer", () => {
  const numbers = [randomUUID(), randomUUID(), randomUUID()], stop = { action: "stop", hostId: HOST, handoverIds: numbers };
  const says = (hosts: HandoverHosts, ...answers: unknown[]) => { for (const answer of answers) vi.mocked(hosts.read).mockResolvedValueOnce(typeof answer === "string" || answer === null ? { ok: true, result: { stop: answer } } : answer as never); };

  it("ends all that was sent to that chat, what waits first, and names this computer as its sender", async () => {
    const { ask, hosts, cloud } = setup();
    says(hosts, "ended", "ended", "over");
    expect((await ask(stop))?.data).toEqual({ result: "ended" });
    expect(vi.mocked(hosts.read).mock.calls).toEqual(numbers.map(handoverId => [HOST, "agent.handoverStop", { kind: "host", hostId: HOST }, { handoverId, from: THIS }]));
    expect(cloud.stop).not.toHaveBeenCalled(); expect(hosts.operate).not.toHaveBeenCalled();
  });

  it("says what became of the whole: stopped by it, left to a person who wrote there, or over", async () => {
    for (const [answers, result] of [[["over", "ended", "over"], "ended"], [["over", "person-since", "person-since"], "person-since"], [["over", "over", "over"], "over"], [[null, "over", null], "over"], [[null, null, null], "over"]] as const) {
      const { ask, hosts } = setup(); says(hosts, ...answers);
      expect((await ask(stop))?.data, answers.join()).toEqual({ result });
    }
  });

  it("never claims an end that nobody confirmed", async () => {
    for (const [answers, hostId, words] of [[[{ ok: false, reason: "unknown-operation" }], HOST, "Server needs a newer Zeros before an agent elsewhere can stop work there. The work there may still be running."],
      [[{ ok: false, reason: "not-available" }], HOST, "Server needs a newer Zeros"], [["ended", { ok: false, reason: "not-connected" }], HOST, "Server didn't answer. The work there may still be running."],
      [["ended", { ok: true, result: { stop: "maybe" } }], HOST, "Server didn't answer."], [[], AWAY, "Mac mini isn't connected right now. The work there may still be running."], [[], randomUUID(), "That computer isn't in the list."]] as const) {
      const { ask, hosts } = setup(); says(hosts, ...answers);
      const said = await ask({ ...stop, hostId });
      expect([said?.data, said?.refused]).toEqual([undefined, expect.stringContaining(words)]);
      expect(hosts.read).toHaveBeenCalledTimes(answers.length);
    }
  });
});

describe("the model that an agent names", () => {
  const models = (hosts: HandoverHosts, list: unknown) => vi.mocked(hosts.read).mockImplementation(async (_host, operation) => operation === "agents.list" && list ? { ok: true, result: { checkedAt: 1, agents: [
    { provider: "codex", models: [{ id: "haiku", name: "Not Claude's" }] }, { provider: "claude", ...(list as object) }] } } as never : { ok: false, reason: "not-available" });
  const has = { models: [{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" }, { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }] };
  const named = (model: string | null, more: object = {}) => { const { to } = draft(); return { action: "send", agreed: false, draft: draft({ to: { ...to, model } as never }), ...more }; };

  it("has to be one of that computer's own before the person is asked, by its exact ID", async () => {
    const { ask, hosts } = setup(); models(hosts, has); vi.mocked(hosts.findsModels).mockResolvedValue(false);
    for (const model of ["haiku", "claude-haiku", "Claude-Haiku-5-5", "claude-haiku-5-5[1m]"]) expect((await ask(named(model)))?.data).toEqual({ state: "failed",
      message: `Claude on Server has no model "${model}". It has: claude-haiku-5-5, claude-haiku-4-5. Without a model it takes its default.` });
    expect(hosts.operate).not.toHaveBeenCalled();
    expect(vi.mocked(hosts.read).mock.calls.filter(([, operation]) => operation === "agents.list")).toEqual(Array(4).fill([HOST, "agents.list", undefined, { models: true }]));
    expect((await ask(named("claude-haiku-5-5")))?.data).toMatchObject({ state: "ask", computer: "Server", model: "Claude Haiku 5.5" });
  });

  it("takes only an effort of that model there, and says which there are before the person is asked", async () => {
    const { ask, hosts } = setup(), [first, second] = has.models; models(hosts, { models: [{ ...first, efforts: ["low", "high"] }, second] });
    const said = async (model: string | null, effort: string) => (await ask({ action: "send", agreed: false, draft: draft({ to: { ...draft().to, model, effort } as never }) }))?.data;
    expect(await said("claude-haiku-5-5", "max")).toEqual({ state: "failed", message: '"claude-haiku-5-5" on Server has no effort "max". It has: low, high. Without an effort it takes its default.' });
    expect(await said("claude-haiku-4-5", "low")).toMatchObject({ state: "failed", message: expect.stringContaining("no effort to choose") });
    expect(await said(null, "low")).toMatchObject({ state: "failed", message: expect.stringContaining("Name the model too") });
    expect(await said("haiku", "low")).toMatchObject({ state: "failed", message: expect.stringContaining('has no model "haiku"') });
    expect(hosts.operate).not.toHaveBeenCalled();
    expect(await said("claude-haiku-5-5", "high")).toMatchObject({ state: "ask", model: "Claude Haiku 5.5" });
    expect(vi.mocked(hosts.operate).mock.calls[0]![3]).toMatchObject({ handover: { to: { model: "claude-haiku-5-5", effort: "high" } } });
    // By the efforts of the model that it is there, however the agent named it.
    expect(await said("claude-haiku-5-5[1m]", "high")).toMatchObject({ state: "ask", model: "Claude Haiku 5.5" });
    expect(await said("claude-haiku-5-5[1m]", "max")).toMatchObject({ state: "failed", message: expect.stringContaining('no effort "max". It has: low, high.') });
    // Nobody here knows its efforts, so that computer decides.
    models(hosts, null);
    expect(await said("claude-haiku-5-5", "max")).toMatchObject({ state: "ask" });
  });

  it("may be named with or without the mark for a long context, where that computer finds it so too", async () => {
    const { ask, hosts } = setup(); models(hosts, { models: [...has.models, { id: "claude-opus-5-5[1m]", name: "Claude Opus 5.5" }] });
    for (const [model, name] of [["claude-haiku-5-5[1m]", "Claude Haiku 5.5"], ["claude-opus-5-5", "Claude Opus 5.5"]]) expect((await ask(named(model!)))?.data).toMatchObject({ state: "ask", model: name });
    expect(vi.mocked(hosts.findsModels).mock.calls).toEqual([[HOST], [HOST]]);
    // What was signed and what they said yes to stays as the agent named it.
    expect(vi.mocked(hosts.operate).mock.calls.map(([, , , params]) => (params as { handover: AgentHandover }).handover.to)).toMatchObject([{ model: "claude-haiku-5-5[1m]" }, { model: "claude-opus-5-5" }]);
    expect((await ask(named("claude-opus[1m]")))?.data).toMatchObject({ state: "failed" });
    vi.mocked(hosts.findsModels).mockRejectedValue(new Error("gone"));
    expect((await ask(named("claude-opus-5-5")))?.data).toMatchObject({ state: "failed", message: expect.stringContaining("claude-opus-5-5[1m]") });
  });

  it("holds for work that this app carries for another computer too", async () => {
    const { control, hosts } = setup(); models(hosts, has);
    const handover = (model: string) => handoverFrom(named(model).draft, { accountId: ACCOUNT, name: null }, AWAY)!;
    expect(await control.deliver(handover("haiku"), false, { own: true })).toMatchObject({ state: "failed", message: expect.stringContaining('has no model "haiku"') });
    expect(await control.deliver(handover("claude-haiku-4-5"), false, { own: true })).toMatchObject({ state: "ask", model: "Claude Haiku 4.5" });
  });

  it("is left to a computer that has no list or doesn't answer, and nobody is asked about none or after the yes", async () => {
    const { ask, hosts } = setup();
    for (const list of [null, {}, { models: [] }]) { models(hosts, list); expect((await ask(named("haiku")))?.data).toEqual({ state: "ask", computer: "Server", repository: "website" }); }
    models(hosts, has); vi.mocked(hosts.read).mockClear();
    expect((await ask(named(null)))?.data).not.toHaveProperty("model"); await ask(named("haiku", { agreed: true }));
    expect(vi.mocked(hosts.read).mock.calls.filter(([, operation]) => operation === "agents.list")).toEqual([]);
  });
});

describe("the way from the engine to another computer", () => {
  it("adds the person and this computer itself, and passes the contract's document on", async () => {
    const { ask, hosts } = setup(), sent = draft();
    expect((await ask({ action: "send", draft: sent, agreed: false }))?.data).toEqual({ state: "ask", computer: "Server", repository: "website" });
    const [host, operation, destination, params] = vi.mocked(hosts.operate).mock.calls[0]!;
    expect([host, operation, destination]).toEqual([HOST, "agent.handover", { kind: "workspace", hostId: HOST, workspaceId: WORKSPACE }]);
    const { handover, agreed } = params as { handover: unknown; agreed: boolean };
    expect(agreed).toBe(false);
    expect(AgentHandoverSchema.parse(handover)).toMatchObject({ handoverId: sent.handoverId, sentBy: "agent", startedBy: { accountId: ACCOUNT, name: "Priya", chat: { computerId: THIS, chatId: "lead" } },
      from: { chat: { computerId: THIS, chatId: "middle" }, depth: 1, mode: "auto" } });
  });

  it("refuses a request that names a person, a field it doesn't know or another action, and reaches no computer", async () => {
    const { ask, hosts } = setup();
    for (const request of [{ action: "send", draft: { ...draft(), accountId: randomUUID() }, agreed: true }, { action: "send", draft: draft(), agreed: true, account: ACCOUNT },
      { action: "operate", operation: "workspace.remove" }, { action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true, operation: "git.diff" }])
      expect((await ask(request))?.data).toBeUndefined();
    expect((await ask({ action: "send", draft: draft({ from: { ...draft().from, depth: 9 } }), agreed: false }))?.data).toMatchObject({ state: "failed" });
    expect(hosts.operate).not.toHaveBeenCalled(); expect(hosts.read).not.toHaveBeenCalled();
  });

  it("sends work for a new workspace to the repository", async () => {
    const { ask, hosts } = setup(), { to } = draft();
    if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    vi.mocked(hosts.operate).mockResolvedValue({ ok: true, result: { state: "started", workspaceId: WORKSPACE, chatId: CHAT } });
    const answer = await ask({ action: "send", draft: draft({ to: { ...to, workspace: { kind: "new", name: null, baseBranch: "feature-x" } } }), agreed: true });
    expect(answer?.data).toEqual({ state: "started", workspaceId: WORKSPACE, chatId: CHAT, computer: "Server" });
    expect(vi.mocked(hosts.operate).mock.calls[0]!.slice(0, 3)).toEqual([HOST, "agent.handoverApart", { kind: "repository", hostId: HOST, repositoryId: "web" }]);
  });

  it("follows work that takes long to begin, or whose answer was lost, and never sends it a second time", async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const { ask, hosts } = setup(), begun = { state: "started", workspaceId: WORKSPACE, chatId: CHAT }, operationId = randomUUID();
    const sent = async (states: ReturnType<HandoverHosts["status"]> extends Promise<infer R> ? R[] : never, agreed = true, after = 700_000) => {
      let n = 0;
      vi.mocked(hosts.operate).mockReset().mockResolvedValueOnce({ ok: false, reason: "uncertain", operationId }).mockResolvedValue({ ok: false, reason: "not-connected" });
      vi.mocked(hosts.status).mockReset().mockImplementation(async () => states[Math.min(n++, states.length - 1)]!);
      const answer = ask({ action: "send", draft: draft(), agreed }), from = Date.now();
      let took = 0; void answer.then(() => { took = Date.now() - from; });
      await vi.advanceTimersByTimeAsync(after);
      return { data: (await answer)?.data, took, sends: vi.mocked(hosts.operate).mock.calls.length };
    };
    const at = (state: string, rest: object = {}) => ({ ok: true as const, result: { state, ...rest } }), gone = { ok: false as const, reason: "not-connected" };
    // A large repository: three minutes until its workspace is there.
    const slow = await sent([...Array.from({ length: 40 }, () => at("accepted")), at("succeeded", { result: begun })]);
    expect(slow).toMatchObject({ data: { ...begun, computer: "Server" }, sends: 1 }); expect(slow.took).toBeGreaterThan(120_000);
    expect(await sent([gone, gone, gone, at("succeeded", { result: begun })])).toMatchObject({ data: begun, sends: 1 });
    expect(await sent([at("failed", { error: { code: "workspace-limit", message: "You have reached the number of workspaces." } })])).toMatchObject({ data: { state: "failed", message: "You have reached the number of workspaces." }, sends: 1 });
    expect(await sent([gone, at("unconfirmed", { operationId })])).toMatchObject({ data: { state: "failed", message: expect.stringContaining("Nothing was started there") }, sends: 1 });
    // It stays away, or never says more than that it has it.
    expect(await sent([gone])).toMatchObject({ data: { state: "unknown" }, sends: 2 });
    expect(await sent([at("accepted")])).toMatchObject({ data: { state: "unknown" }, sends: 2 });
    expect(await sent([gone], false)).toMatchObject({ data: { state: "failed", message: "Server didn't answer. Nothing was started there." } });
    // It started anew meanwhile: its own record of the work, by its number, still knows.
    vi.mocked(hosts.status).mockReset().mockResolvedValue(at("unknown"));
    vi.mocked(hosts.operate).mockReset().mockResolvedValueOnce({ ok: false, reason: "outcome-unknown", operationId }).mockResolvedValueOnce({ ok: true, result: begun });
    const known = ask({ action: "send", draft: draft(), agreed: true }); await vi.advanceTimersByTimeAsync(5_000);
    expect((await known)?.data).toMatchObject(begun);
    expect(vi.mocked(hosts.operate).mock.calls.map(call => (call[3] as { agreed: boolean }).agreed)).toEqual([true, false]);
  });

  it("asks once what became of it when nothing can be looked up, and never sends the yes a second time", async () => {
    const { ask, hosts } = setup(), operate = vi.mocked(hosts.operate), begun = { state: "running", workspaceId: WORKSPACE, chatId: CHAT };
    operate.mockResolvedValueOnce({ ok: false, reason: "uncertain" }).mockResolvedValueOnce({ ok: true, result: begun });
    expect((await ask({ action: "send", draft: draft(), agreed: true }))?.data).toEqual({ ...begun, computer: "Server" });
    expect(operate.mock.calls.map(call => (call[3] as { agreed: boolean }).agreed)).toEqual([true, false]);
    for (const second of [{ ok: true, result: { state: "ask" } }, { ok: false, reason: "not-connected" }]) {
      operate.mockResolvedValueOnce({ ok: false, reason: "outcome-unknown" }).mockResolvedValueOnce(second);
      expect((await ask({ action: "send", draft: draft(), agreed: true }))?.data).toEqual({ state: "unknown" });
    }
  });

  it("says what stopped it, in words for the agent", async () => {
    const { ask, hosts } = setup(), send = async () => (await ask({ action: "send", draft: draft(), agreed: true }))?.data;
    vi.mocked(hosts.operate).mockResolvedValueOnce({ ok: true, result: { state: "refused", reason: "busy" } });
    expect(await send()).toEqual({ state: "refused", reason: "busy" });
    vi.mocked(hosts.operate).mockResolvedValueOnce({ ok: false, reason: "failed", error: { code: "workspace-limit", message: "You have reached the number of workspaces." } });
    expect(await send()).toEqual({ state: "failed", message: "You have reached the number of workspaces." });
    vi.mocked(hosts.operate).mockResolvedValueOnce({ ok: false, reason: "not-connected" });
    expect(await send()).toEqual({ state: "failed", message: "Server isn't connected right now." });
    const { to } = draft(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    for (const [computerId, message] of [[AWAY, "Mac mini isn't connected right now."], [randomUUID(), "That computer isn't in the list. Read computer.list again."]] as const)
      expect((await ask({ action: "send", draft: draft({ to: { ...to, at: { at: "computer", computerId } } }), agreed: false }))?.data).toEqual({ state: "failed", message });
    vi.mocked(hosts.takes).mockResolvedValueOnce(false);
    expect(await send()).toEqual({ state: "failed", message: "Server needs a newer Zeros before it can take work from agents." });
  });

  it("lists what a start needs, and only what this person may use there", async () => {
    const { ask, hosts } = setup();
    expect((await ask({ action: "computers" }))?.data).toEqual([
      { computer: HOST, name: "Server", online: true, takesWork: "asks", agents: ["claude"],
        repositories: [{ repository: "web", name: "website", newWorkspaces: true }, { repository: "app", name: "app", newWorkspaces: false }] },
      { computer: AWAY, name: "Mac mini", online: false, takesWork: "no", agents: [], repositories: [{ repository: "web", name: "web", newWorkspaces: false }] },
    ]);
    vi.mocked(hosts.takes).mockResolvedValue(false);
    expect((await ask({ action: "computers" }))?.data).toMatchObject([{ takesWork: "no" }, { takesWork: "no" }]);
    vi.mocked(hosts.read).mockRejectedValue(new Error("private")); vi.mocked(hosts.takes).mockRejectedValue(new Error("private"));
    expect((await ask({ action: "computers" }))?.data).toMatchObject([{ takesWork: "no", agents: [] }, {}]);
  });

  it("answers with all of them after five seconds when one never does, and says which one that was", async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const { ask, control, hosts } = setup(), [server] = hosts.list(), SLOW = randomUUID(), read = vi.mocked(hosts.read), before = read.getMockImplementation()!;
    hosts.list = () => [server!, { ...server!, hostId: SLOW, name: "Lab" }, { ...server!, hostId: AWAY, name: "Tower" }];
    read.mockImplementation((host, ...rest) => host === SLOW ? new Promise(() => {}) : before(host, ...rest));
    const listed = ask({ action: "computers" }), carried = control.computers({ own: true, may: () => true, cloud: { organization: null } }), at = Date.now();
    let after = 0; void listed.then(() => { after = Date.now() - at; });
    await vi.advanceTimersByTimeAsync(4_999); expect(after).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const note = "It didn't answer just now. Try again in a moment.", three = [{ name: "Server", takesWork: "asks", agents: ["claude"] }, { computer: SLOW, name: "Lab", online: true, takesWork: "no", agents: [], note }, { name: "Tower", takesWork: "asks" }];
    expect([(await listed)?.data, after]).toMatchObject([three, 5_000]); expect(await carried).toMatchObject(three);
    expect(HANDOVER_RESULTS.computers.safeParse(await carried).success).toBe(true);
  });

  it("doesn't take a computer that can't be read now for an older one", async () => {
    const { ask, hosts } = setup(); vi.mocked(hosts.takes).mockResolvedValue(null);
    expect((await ask({ action: "computers" }))?.data).toMatchObject([{ name: "Server", takesWork: "no", note: "It didn't answer just now. Try again in a moment." }, { name: "Mac mini" }]);
    expect((await ask({ action: "send", draft: draft(), agreed: true }))?.data).toEqual({ state: "failed", message: "Server didn't answer. Nothing was started there." });
    expect(hosts.operate).not.toHaveBeenCalled();
    vi.mocked(hosts.takes).mockResolvedValue(false); expect(((await ask({ action: "computers" }))?.data as HandoverComputer[])[0]).not.toHaveProperty("note");
  });

  it("says of Cloud too that it didn't answer, since an agent would take a list without it for a no", async () => {
    const { ask, cloud, control } = setup(), row = { computer: "cloud", name: "Cloud", online: true, takesWork: "no", repositories: [], agents: [], note: "It didn't answer just now. Try again in a moment." };
    cloud.row.mockRejectedValue(new Error("offline"));
    expect(((await ask({ action: "computers" }))?.data as HandoverComputer[]).at(-1)).toEqual(row);
    expect(await control.computers({ own: false, may: () => false, cloud: { organization: ORGANIZATION } })).toEqual([row]);
    // Without a way there it still isn't named.
    cloud.row.mockResolvedValue(null); expect((await ask({ action: "computers" }))?.data).toHaveLength(2);
  });

  it("tells an agent what the person chose there, and still that a computer asks when it can't say", async () => {
    const { ask, control, hosts } = setup(), WEB = { projectId: "web", revision: null }, APP = { projectId: "app", revision: null }, read = vi.mocked(hosts.read), before = read.getMockImplementation()!;
    const says = async (setting: object | null, change: object = {}) => {
      read.mockImplementation(async (host, operation, ...rest) => operation !== "hostAutomation.show" ? before(host, operation, ...rest) : { ok: true, result: {
        setting, kind: "repositories", projects: [{ ...WEB, name: "website" }, { ...APP, name: "app" }], administrator: null, fromServer: false, fromComputers: false, ...change } });
      return ((await ask({ action: "computers" }))?.data as { takesWork: string }[])[0]!.takesWork;
    };
    const always = (...projects: object[]) => ({ agents: "always", cloud: false, computers: false, projects });
    expect([await says(null), await says({ agents: "ask" }), await says({ agents: "disabled" }), await says(always(WEB)), await says(always(WEB, APP)), await says(always(WEB, { ...APP, revision: 3 }))])
      .toEqual(["asks", "asks", "no", "asks", "yes", "asks"]);
    expect([await says(always(WEB, APP), { administrator: "disabled" }), await says({ agents: "later" })]).toEqual(["no", "asks"]);
    // Work that this app only carries: the person lets their own computers in by itself, and nobody can for an organization's.
    const carried = async (own: boolean) => (await control.computers({ own, may: () => true }))[0]!.takesWork, both = [await carried(true), await carried(false)];
    await says({ ...always(WEB, APP), computers: true });
    expect([both, await carried(true), await carried(false)]).toEqual([["asks", "asks"], "yes", "asks"]);
  });

  it("offers \"Always\" by the project's own name where it would count, and keeps it before the work goes out", async () => {
    const { ask, hosts } = setup(), WEB = { projectId: randomUUID(), revision: 2 }, order: string[] = [], { to } = draft(), read = vi.mocked(hosts.read);
    if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    const asking = { ...to, mode: "ask" as const };
    const shown = (change: object = {}) => read.mockImplementation(async (_host, _operation, _destination, params) => ({ ok: true, result: { setting: null, kind: "projects", projects: [{ ...WEB, name: "Acme web" }], administrator: null, fromServer: false, fromComputers: false,
      repository: params.repositoryId === "web" ? { ...WEB, name: "Acme web" } : null, ...change } }));
    vi.mocked(hosts.operate).mockImplementation(async (_host, operation, _destination, params) => { order.push(operation); return operation === "hostAutomation.set" ? { ok: true, result: { saved: true } } : { ok: true, result: (params as { agreed: boolean }).agreed ? { state: "started", workspaceId: WORKSPACE, chatId: CHAT } : { state: "ask" } }; });
    const sent = async (change: object, request: object = { agreed: false }) => (await ask({ action: "send", draft: draft({ from: { ...draft().from, mode: "full" }, to: { ...asking, ...change } }), ...request }))?.data;
    shown();
    expect(await sent({})).toEqual({ state: "ask", computer: "Server", repository: "website", always: "Acme web" });
    // Work with full access asks each time, whatever was chosen. An older computer can't say which project it is.
    for (const change of [{ mode: "full" }, { projectId: "app" }]) expect(await sent(change)).not.toHaveProperty("always");
    shown({ repository: undefined }); expect(await sent({})).not.toHaveProperty("always");
    read.mockResolvedValue({ ok: false, reason: "invalid-params" }); expect(await sent({})).not.toHaveProperty("always");
    shown(); order.length = 0; vi.mocked(hosts.operate).mockClear();
    expect(await sent({}, { agreed: true, always: true })).toMatchObject({ state: "started" });
    expect([order, vi.mocked(hosts.operate).mock.calls[0]!.slice(2)]).toEqual([["hostAutomation.set", "agent.handover"], [{ kind: "host", hostId: HOST }, { setting: { agents: "always", cloud: false, computers: false, projects: [WEB] } }]]);
    // A yes for once keeps nothing.
    order.length = 0; await sent({}, { agreed: true });
    expect(order).toEqual(["agent.handover"]);
  });

  it("keeps \"Always\" for work from Cloud only where that computer takes it, and opens nothing else with it", async () => {
    const { hosts } = setup(), WEB = { projectId: randomUUID(), revision: 2, name: "Acme web" }, APP = { projectId: randomUUID(), revision: 1 }, { to } = draft();
    if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    const offered = (change: object = {}) => {
      vi.mocked(hosts.read).mockResolvedValue({ ok: true, result: { setting: null, kind: "projects", projects: [WEB, { ...APP, name: "app" }], administrator: null, fromServer: true, fromComputers: true, repository: WEB, ...change } });
      return handoverAlways(hosts, { to: { ...to, mode: "ask" } }, "server");
    };
    const { projectId, revision } = WEB, others = { agents: "always", cloud: false, computers: false, projects: [APP] };
    for (const refused of [{ fromServer: false }, { repository: null }, { administrator: "disabled" }, { setting: others }]) expect(await offered(refused)).toBeNull();
    const allowed = await offered();
    expect(allowed?.name).toBe("Acme web");
    vi.mocked(hosts.operate).mockRejectedValueOnce(new Error("away"));
    await allowed!.save();
    expect(hosts.operate).toHaveBeenCalledExactlyOnceWith(HOST, "hostAutomation.set", { kind: "host", hostId: HOST }, { setting: { agents: "always", cloud: true, computers: false, projects: [{ projectId, revision }] } });
  });

  it("hands work that it only carries to a computer that can tell it apart, and to no older one", async () => {
    const { control, hosts } = setup(), work = handoverFrom(draft(), { accountId: ACCOUNT, name: null }, AWAY)!;
    expect(await control.deliver(work, true, { own: false })).toMatchObject({ state: "ask" });
    expect(vi.mocked(hosts.operate).mock.lastCall![3]).toEqual({ handover: work, agreed: true, carried: { own: false } });
    vi.mocked(hosts.carries).mockResolvedValue(false); vi.mocked(hosts.operate).mockClear();
    expect(await control.deliver(work, true, { own: true })).toEqual({ state: "failed", message: "Server needs a newer Zeros before it can take work from agents." });
    expect((await control.computers({ own: true, may: () => true }))[0]).toMatchObject({ takesWork: "no" });
    // One that it may not know of isn't even asked.
    vi.mocked(hosts.read).mockClear();
    expect(await control.computers({ own: false, may: hostId => hostId === AWAY })).toMatchObject([{ computer: AWAY }]);
    expect(hosts.read).not.toHaveBeenCalled();
    expect(hosts.operate).not.toHaveBeenCalled();
  });

  it("says when work only waits its turn there, also after a Stop, and never of work that failed or ended", async () => {
    const { ask, hosts } = setup(), turnId = randomUUID(), done = (stopReason: string) => [{ seq: 1, turnId, recordedAt: 1, kind: "done", stopReason }];
    const read = async (entries: object[], waiting: number, paused: object | null) => {
      vi.mocked(hosts.read).mockImplementation(async (_host, operation) => ({ ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: Array.from({ length: waiting }, () => ({})), paused } : { entries, hasMore: false } }));
      const { state, waiting: said } = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: false }))!.data as { state: string; waiting?: string };
      return [state, said];
    };
    const stopped = { reason: "cancelled" };
    expect(await read([], 1, null)).toEqual(["working", "first"]);
    expect(await read(done("cancelled"), 1, stopped)).toEqual(["working", "first"]);
    expect(await read([{ seq: 1, turnId, recordedAt: 1, kind: "text", text: "On it" }], 1, null)).toEqual(["working", "behind"]);
    expect(await read(done("failed"), 1, stopped)).toEqual(["error", undefined]);
    expect(await read(done("end_turn"), 0, null)).toEqual(["idle", undefined]);
  });

  it("reads one chat's state and its text, not its tools", async () => {
    const { ask, hosts } = setup(), at = 5, turnId = randomUUID();
    const entries: object[] = [{ seq: 1, turnId, recordedAt: at, kind: "user", text: "Run the tests" }, { seq: 2, turnId, recordedAt: at, kind: "update", update: {} }, { seq: 3, turnId, recordedAt: at, kind: "text", text: "All " },
      { seq: 4, turnId, recordedAt: at, kind: "text", text: "green." }];
    vi.mocked(hosts.read).mockImplementation(async (_host, operation) => ({ ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: [], paused: null } : { entries, hasMore: false } }));
    const read = async (messages = true) => (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages }))?.data as { state: string; messages: object[] };
    const first = await read();
    expect(first.state).toBe("working");
    expect(first.messages).toEqual([{ id: "1", role: "user", text: "Run the tests", createdAt: at }, { id: "3", role: "assistant", text: "All green.", createdAt: at }]);
    entries.push({ seq: 5, turnId, recordedAt: at, kind: "done", stopReason: "end_turn" });
    expect((await read()).state).toBe("idle");
    vi.mocked(hosts.pending).mockResolvedValue({ ok: true, result: { requests: [{ chatId: CHAT, workspaceId: WORKSPACE }] } });
    expect((await read()).state).toBe("needs_answer");
    // Only the state: the last entry is enough. What ended with its computer isn't done.
    vi.mocked(hosts.pending).mockResolvedValue({ ok: true, result: { requests: [] } }); vi.mocked(hosts.read).mockClear();
    expect(await read(false)).toMatchObject({ state: "idle", messages: [] });
    expect(vi.mocked(hosts.read).mock.calls[0]!.slice(1)).toEqual(["messages.window", { kind: "workspace", hostId: HOST, workspaceId: WORKSPACE }, { chatId: CHAT, limit: 1 }]);
    for (const end of [{ kind: "done", stopReason: "interrupted" }, { kind: "gap", missing: 1 }]) { entries.push({ seq: 6, turnId, recordedAt: at, ...end }); expect((await read(false)).state).toBe("error"); }
  });

  it("lets chats here go on by themselves where there is another place, until Zeros says no", async () => {
    const said: [boolean, boolean][] = [], { hosts, cloud } = setup();
    const control = new AgentHandoverControl({ hosts, cloud, entitled: () => true, any: (...now) => { said.push(now); }, person: () => ({ accountId: ACCOUNT, name: null }), computerId: () => THIS, write: () => true });
    control.results(false); control.results(true);
    await control.reaches(true); control.results(true); control.results(false); await control.reaches(true); control.results(true); await control.reaches(null);
    expect(said).toEqual([[false, false], [false, false], [true, true], [true, false], [true, false], [true, true], [false, false]]);
  });

  it("asks Zeros before a chat goes on only when it hasn't been heard for five minutes, and goes on without an answer", async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const { hosts, cloud } = setup(), lines: { data?: unknown }[] = []; let entitled = true;
    const control = new AgentHandoverControl({ hosts, cloud, entitled: () => entitled, any: () => {}, person: () => ({ accountId: ACCOUNT, name: null }), computerId: () => THIS, write: line => { lines.push(JSON.parse(line)); return true; } });
    const may = async () => { await control.receive({ type: "handover.request", requestId: randomUUID(), action: "results" }); return [lines.at(-1)!.data, cloud.row.mock.calls.length]; };
    cloud.row.mockRejectedValueOnce(new Error("No answer")); expect(await may()).toEqual([true, 1]);
    expect(cloud.row.mock.calls[0]).toEqual([{}, 4_000]);
    cloud.row.mockImplementationOnce(async () => { control.results(false); return null; }); expect(await may()).toEqual([false, 2]);
    vi.advanceTimersByTime(5 * 60_000 - 1); expect(await may()).toEqual([false, 2]);
    cloud.row.mockImplementationOnce(async () => { control.results(true); return null; }); vi.advanceTimersByTime(1); expect(await may()).toEqual([true, 3]);
    entitled = false; vi.advanceTimersByTime(60 * 60_000); expect(await may()).toEqual([true, 3]);
  });

  it("knows that a person stopped the work there: by that computer's word, or by an older one's last entry", async () => {
    const { ask, hosts } = setup(), turnId = randomUUID(), work = randomUUID();
    let state: string | null | undefined, stopReason = "end_turn";
    vi.mocked(hosts.read).mockImplementation(async (_host, operation) => operation === "agent.handoverState" ? state === undefined ? { ok: false, reason: "unknown-operation" }
      : { ok: true, result: { standing: state && { state, reason: null, chat: null, result: null } } } as never : { ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: [], paused: null } : { entries: [{ seq: 2, turnId, recordedAt: 9, kind: "done", stopReason }] } });
    const read = async (more: object = { work }) => { const { state: now, stopped } = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: false, ...more }))!.data as HandoverChat; return [now, stopped]; };
    // Stopped, never begun, or unknown there: nothing to tell. A turn that failed is something to tell.
    for (state of ["stopped", "refused", "denied", "no-answer", "dropped", null]) expect(await read(), String(state)).toEqual(["idle", true]);
    state = "done"; expect(await read()).toEqual(["idle", undefined]);
    state = "failed"; expect(await read()).toEqual(["error", undefined]);
    // This work was done, and the person stopped a turn of their own after it.
    stopReason = "cancelled"; state = "done"; expect(await read()).toEqual(["idle", undefined]);
    // Or that turn failed.
    stopReason = "failed"; expect(await read()).toEqual(["idle", undefined]);
    stopReason = "cancelled";
    state = undefined; expect(await read()).toEqual(["idle", true]); expect(await read({})).toEqual(["idle", true]);
    stopReason = "end_turn"; expect(await read()).toEqual(["idle", undefined]);
  });

  it("asks a computer whether this work is over once the turn there has ended, and takes its word", async () => {
    const { ask, hosts } = setup(), turnId = randomUUID(), work = randomUUID();
    const entries = [{ seq: 1, turnId, recordedAt: 5, kind: "user", text: "Test it" }, { seq: 2, turnId, recordedAt: 9, kind: "done", stopReason: "end_turn" }];
    let standing: unknown = { ok: true, result: { standing: { state: "running", reason: null, chat: null, result: null } } };
    vi.mocked(hosts.read).mockImplementation(async (_host, operation) => operation === "agent.handoverState" ? standing as never : { ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: [], paused: null } : { entries } });
    const read = async (more: object = { work }) => { const { state, endedAt } = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: false, ...more }))!.data as HandoverChat; return [state, endedAt]; };
    // Its agent handed something on, and the answer will start another turn there.
    expect(await read()).toEqual(["working", null]);
    expect(vi.mocked(hosts.read).mock.calls.at(-1)).toEqual([HOST, "agent.handoverState", { kind: "host", hostId: HOST }, { handoverId: work, from: THIS, known: null, waitMs: 0 }]);
    standing = { ok: true, result: { standing: { state: "done", reason: null, chat: null, result: { text: "Done.", cut: false } } } }; expect(await read()).toEqual(["idle", 9]);
    // An older one, one that no longer knows it, and nobody who answers: as the turn there says.
    for (standing of [{ ok: false, reason: "unknown-operation" }, { ok: true, result: { standing: null } }, { ok: false, reason: "no-answer" }]) expect(await read()).toEqual(["idle", 9]);
    expect(await read({})).toEqual(["idle", 9]);
    // While the turn runs nobody has to be asked.
    entries.pop(); vi.mocked(hosts.read).mockClear();
    expect([await read(), vi.mocked(hosts.read).mock.calls.some(([, operation]) => operation === "agent.handoverState")]).toEqual([["working", null], false]);
  });

  it("reads a real agent's words, which its computer records among its steps", async () => {
    const { ask, hosts } = setup(), turnId = randomUUID();
    const says = (messageId: string, text: string, more: object = {}) => ({ sessionUpdate: "agent_message_chunk", messageId, text, ...more });
    const steps: object[] = [says("a", "I'll "), { sessionUpdate: "agent_thought_chunk", messageId: "t", text: "Which system?" }, says("a", "look."),
      { sessionUpdate: "tool_call", toolCallId: "tool", title: "Running uname -a", kind: "execute", status: "completed" }, says("s", "From a subagent", { parentToolId: "tool" }), says("b", "It runs "), says("b", "Linux."), says("c", "Nothing is left running.")];
    const entries: object[] = [{ seq: 1, turnId, recordedAt: 5, kind: "user", text: "Which system runs there?" }, ...steps.map((update, at) => ({ seq: at + 2, turnId, recordedAt: 5, kind: "update", update })), { seq: 10, turnId, recordedAt: 5, kind: "done", stopReason: "end_turn" }];
    vi.mocked(hosts.read).mockImplementation(async (_host, operation) => ({ ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: [], paused: null } : { entries, hasMore: false } }));
    const { state, messages } = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true }))?.data as { state: string; messages: { id: string; role: string; text: string }[] };
    expect([state, messages.map(({ id, role, text }) => [id, role, text])]).toEqual(["idle", [["1", "user", "Which system runs there?"], ["2", "assistant", "I'll look."], ["7", "assistant", "It runs Linux."], ["9", "assistant", "Nothing is left running."]]]);
    // What an entry that couldn't be kept held in between is unknown, so the rest never reads as one sentence.
    entries.splice(1, entries.length, ...[says("a", "It is not "), null, says("a", "ready.")].map((update, at) => ({ seq: at + 2, turnId, recordedAt: 5, ...(update ? { kind: "update", update } : { kind: "gap", missing: 1 }) })));
    const cut = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true }))?.data as { messages: { text: string }[] };
    expect(cut.messages.slice(1).map(({ text }) => text)).toEqual(["It is not ", "ready."]);
  });

  it("reads as far back as an answer begins, or as the message the agent has read", async () => {
    const { ask, hosts } = setup(), [first, second] = [randomUUID(), randomUUID()], words = Array.from({ length: 450 }, (_, at) => `w${at} `);
    const says = (turnId: string, text: string) => ({ turnId, kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: "a", text } });
    const all: { seq: number; [key: string]: unknown }[] = [{ turnId: first, kind: "user", text: "Look" }, ...words.map(word => says(first, word)), { turnId: first, kind: "done", stopReason: "end_turn" },
      { turnId: second, kind: "user", text: "Explain" }, ...words.map(word => says(second, word)), { turnId: second, kind: "done", stopReason: "end_turn" }].map((row, at) => ({ seq: at + 1, recordedAt: 5, ...row }));
    // As a computer answers: the newest 200 before the one given.
    const read = async (after?: string) => {
      vi.mocked(hosts.read).mockImplementation(async (_host, operation, _at, params) => {
        if (operation === "chats.queue") return { ok: true, result: { chatId: CHAT, waiting: [], paused: null } };
        const { before = Infinity, limit = 200 } = params as { before?: number; limit?: number }, older = all.filter(row => row.seq < before);
        return { ok: true, result: { entries: older.slice(-limit), hasOlder: older.length > limit } };
      });
      const { messages } = (await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true, ...(after && { after }) }))?.data as { messages: { id: string; text: string }[] };
      return messages.map(({ id, text }) => [id, text]);
    };
    const answer = words.join("");
    expect(await read()).toEqual([["453", "Explain"], ["454", answer]]);
    expect(await read("1")).toEqual([["2", answer], ["453", "Explain"], ["454", answer]]);
    expect(await read("453")).toEqual([["454", answer]]);
    // A turn too long for that: its newest messages, never one that is cut, and nothing when that is all.
    const long = Array.from({ length: 3_000 }, () => says(first, "x")), tool = { turnId: first, kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Run", kind: "execute", status: "completed" } };
    const end = { turnId: first, kind: "update", update: { sessionUpdate: "agent_message_chunk", messageId: "b", text: "Done." } };
    all.splice(1, all.length, ...[...long, tool, end].map((row, at) => ({ seq: at + 2, recordedAt: 5, ...row })));
    for (const seen of [undefined, "1"]) expect(await read(seen)).toEqual([["3003", "Done."]]);
    all.splice(-2);
    expect(await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true })).toMatchObject({ refused: "The other computer's answer is too long." });
  });

  it("hands work for Cloud to Zeros' server as this person's, and never what it only carries", async () => {
    const { ask, cloud, hosts, control } = setup(), { to } = draft();
    if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    const goal = { ...to, at: { at: "cloud" as const }, projectId: `${ORGANIZATION}/${randomUUID()}` };
    expect((await ask({ action: "send", draft: draft({ to: goal }), agreed: true }))?.data).toMatchObject({ state: "started", computer: "Cloud" });
    const [work, agreed] = cloud.deliver.mock.calls[0] as unknown as [AgentHandover, boolean];
    expect([agreed, AgentHandoverSchema.parse(work)]).toMatchObject([true, { startedBy: { accountId: ACCOUNT, chat: { computerId: THIS } }, to: { at: { at: "cloud" } } }]);
    // Cloud ends all of a chat at once, so it hears one number.
    const numbers = [randomUUID(), randomUUID()];
    expect((await ask({ action: "stop", hostId: "cloud", handoverIds: numbers }))?.data).toEqual({ result: "person-since" });
    expect(cloud.stop.mock.calls).toEqual([[numbers[0], { computer: THIS }]]);
    // An agent on a computer that doesn't know Cloud as a place: neither the list nor the way there.
    expect(await control.deliver(work, true, { own: true })).toMatchObject({ state: "failed" });
    expect((await control.computers({ own: true, may: () => true })).map(({ computer }) => computer)).not.toContain("cloud");
    expect(cloud.row).not.toHaveBeenCalled(); expect(cloud.deliver).toHaveBeenCalledTimes(1);
    // One that does, for the organization that its computer belongs to.
    cloud.row.mockResolvedValue({ computer: "cloud", name: "Cloud", online: true, takesWork: "asks", repositories: [], agents: [] });
    const carried = { own: false, may: () => false, cloud: { organization: ORGANIZATION } };
    expect((await control.computers(carried)).map(({ computer }) => computer)).toEqual(["cloud"]);
    expect(await control.deliver(work, true, carried)).toMatchObject({ state: "started" });
    expect([cloud.row.mock.calls, cloud.deliver.mock.calls.at(-1)]).toEqual([[[{ organization: ORGANIZATION }, 10_000]], [work, true, { organization: ORGANIZATION }]]);
    expect(control.carriedCloud()).toBe(cloud); expect(hosts.operate).not.toHaveBeenCalled();
  });

  it("lists Cloud beside the computers, and tells the engine of other places only where there is one", async () => {
    const row: HandoverComputer = { computer: "cloud", name: "Cloud", online: true, takesWork: "asks", repositories: [], agents: ["claude"] }, { ask, cloud, control, told, switchTo, signOut } = setup();
    expect((await ask({ action: "computers" }))?.data).toHaveLength(2);
    await control.reaches(false); await control.reaches(false);
    // Asked once: that there is none stays true for a while.
    expect([told, cloud.row.mock.calls.length]).toEqual([[false, false], 2]);
    cloud.row.mockResolvedValue(row);
    expect(((await ask({ action: "computers" }))?.data as HandoverComputer[]).map(({ computer }) => computer)).toEqual([HOST, AWAY, "cloud"]);
    switchTo({ accountId: randomUUID(), name: null });
    await control.reaches(false);
    expect(told.slice(2)).toEqual([false, true]);
    await control.reaches(null); signOut(); await control.reaches(true);
    expect(told.slice(4)).toEqual([false, false]);
  });

  it("asks Zeros for nothing where the account may not use other places, or that isn't known", async () => {
    const { ask, cloud, control, told, loseRole } = setup(), { to } = draft();
    if (to.kind !== "new-chat") throw new Error("Expected a new chat");
    loseRole();
    await control.reaches(false); await control.reaches(true);
    expect(told).toEqual([false, true]);
    expect((await ask({ action: "computers" }))?.data).toHaveLength(2);
    for (const request of [{ action: "send", draft: draft({ to: { ...to, at: { at: "cloud" }, projectId: "x" } }), agreed: true }, { action: "read", hostId: "cloud", workspaceId: WORKSPACE, chatId: CHAT, messages: false }, { action: "stop", hostId: "cloud", handoverIds: [CHAT] }])
      expect((await ask(request))?.refused).toBe("This account can't hand work to Cloud yet.");
    for (const way of Object.values(cloud)) expect(way).not.toHaveBeenCalled();
  });

  it("asks again soon when Zeros couldn't be asked, and counts Cloud only where work can start there", async () => {
    vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); });
    const { cloud, control, told, switchTo } = setup(), row: HandoverComputer = { computer: "cloud", name: "Cloud", online: true, takesWork: "asks", repositories: [], agents: ["claude"] };
    cloud.row.mockRejectedValue(new Error("offline"));
    await control.reaches(false);
    await vi.advanceTimersByTimeAsync(125_000);
    expect([cloud.row.mock.calls.length, told]).toEqual([3, [false, false, false]]);
    // Somebody without a computer has no other event that would make the app ask.
    cloud.row.mockResolvedValue(row);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(told.at(-1)).toBe(true);
    // Nobody is admitted any more: nothing is asked for them.
    switchTo({ accountId: randomUUID(), name: null }); cloud.row.mockReset().mockRejectedValue(new Error("offline"));
    await control.reaches(false); await control.reaches(null);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(cloud.row).toHaveBeenCalledTimes(1);
    cloud.row.mockReset().mockResolvedValue({ ...row, takesWork: "no" }); told.length = 0;
    await control.reaches(false);
    expect(told).toEqual([false]);
  });

  it("lets Cloud hold a question without keeping others from asking, and ends it when nobody waits", async () => {
    const { ask, cloud, control, lines } = setup(), signals: AbortSignal[] = [];
    cloud.read.mockImplementation((async (_at: object, _whole: boolean, _by: object, { signal }: { signal: AbortSignal }) => { signals.push(signal); await new Promise(resolve => signal.addEventListener("abort", resolve)); throw new Error("ended"); }) as never);
    const ids = Array.from({ length: 20 }, () => randomUUID()), held = ids.map(requestId => control.receive({ type: "handover.request", requestId, action: "read", hostId: "cloud", workspaceId: WORKSPACE, chatId: CHAT, messages: false, known: "working" }));
    expect((await ask({ action: "send", draft: draft(), agreed: false }))?.data).toMatchObject({ state: "ask" });
    await control.receive({ type: "handover.cancel", requestId: ids[0] });
    await held[0];
    expect([signals.length, signals.filter(signal => signal.aborted).length, lines.filter(line => line.requestId === ids[0]).length]).toEqual([20, 1, 1]);
    for (const requestId of ids.slice(1)) await control.receive({ type: "handover.cancel", requestId });
    await Promise.all(held);
  });

  it("says so when an answer doesn't fit the pipe", async () => {
    const { ask, hosts, narrow } = setup();
    vi.mocked(hosts.read).mockImplementation(async (_host, operation) => ({ ok: true, result: operation === "chats.queue" ? { chatId: CHAT, waiting: [], paused: null } : { entries: [{ seq: 1, turnId: "t", recordedAt: 1, kind: "text", text: "x".repeat(4_000) }], hasMore: false } }));
    narrow(1_000);
    expect(await ask({ action: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, messages: true })).toMatchObject({ refused: "The other computer's answer is too long." });
  });

  it("gives no answer for another account than the one it was asked under, and none when signed out", async () => {
    const { ask, hosts, switchTo, signOut } = setup();
    vi.mocked(hosts.operate).mockImplementationOnce(async () => { switchTo({ accountId: randomUUID(), name: null }); return { ok: true, result: { state: "started", workspaceId: WORKSPACE, chatId: CHAT } }; });
    expect(await ask({ action: "send", draft: draft(), agreed: true })).toMatchObject({ refused: expect.any(String) });
    signOut(); vi.mocked(hosts.operate).mockClear();
    expect(await ask({ action: "send", draft: draft(), agreed: true })).toMatchObject({ refused: "Sign in to Zeros to hand work to another computer." });
    expect(hosts.operate).not.toHaveBeenCalled();
  });
});
