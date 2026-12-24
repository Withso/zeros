import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentHandoverSchema } from "@zeros/protocol/agent-handover";
import { handoverFrom, type AgentHandoverDraft } from "../../../shared/agent-handover";
import { AgentHandoverControl, type HandoverHosts } from "../agent-handover-control";

const ACCOUNT = randomUUID(), THIS = randomUUID(), HOST = randomUUID(), AWAY = randomUUID(), WORKSPACE = randomUUID(), CHAT = randomUUID();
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
    takes: vi.fn(async () => true), carries: vi.fn(async () => true),
    operate: vi.fn(async () => ({ ok: true, result: { state: "ask" } })),
    read: vi.fn(async (_host: string, operation: string) => operation === "agents.list" ? { ok: true, result: { checkedAt: 1, agents: [
      { provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [] },
      { provider: "codex", installed: null, runtime: null, signIn: "signed-out", allowed: true, unavailable: ["signed-out"] }] } } : { ok: false, reason: "not-available" }),
    pending: vi.fn(async () => ({ ok: true, result: { requests: [] } })),
    status: vi.fn(async () => ({ ok: false, reason: "not-connected" })),
  };
  let room = Infinity;
  const control = new AgentHandoverControl({ hosts, person: () => person, computerId: () => THIS, write: line => { if (line.length > room) return false; lines.push(JSON.parse(line)); return true; } });
  const ask = async (request: object) => {
    const requestId = randomUUID(); await control.receive({ type: "handover.request", requestId, ...request });
    return lines.find(line => line.requestId === requestId);
  };
  return { hosts, control, ask, lines, narrow: (length: number) => { room = length; }, signOut: () => { person = null; }, switchTo: (next: typeof person) => { person = next; } };
}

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
