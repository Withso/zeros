import { describe, expect, it, vi } from "vitest";
import { remoteScopedId } from "../remote-host";
import { cloudBrief, cloudToolDefinitions, ELSEWHERE_BEGUN, ELSEWHERE_QUEUED, elsewhereToolDefinitions, elsewhereWaited, executeWorkspaceTool, HANDED_OVER_OPERATIONS, handedOverToolDefinitions, WorkspaceToolError, workspaceToolDefinitions, type WorkspaceBackend, type WorkspaceStatus } from "../workspace-tools";

const COMPUTER = "44444444-4444-4444-8444-444444444444";
const backend = (extra: Partial<WorkspaceBackend> = {}): WorkspaceBackend => ({ placement: "local", writable: true, sessionId: "me", workspaceId: "ws", run: vi.fn(async () => ({ sessionId: "s", workspaceId: "ws", name: "n", agent: "claude", link: "l" })), ...extra });
const start = { computer: COMPUTER, repository: "web", agent: "claude", text: "Run the tests" };
const create = (host: WorkspaceBackend, input: object, requestId: string | undefined = "one") => executeWorkspaceTool(host, { operation: "session.create", input, ...(requestId ? { requestId } : {}) });

it("tells the host of a fault that nobody foresaw, and of nothing else", async () => {
  const lost = new TypeError("no such method"), fault = vi.fn(), stop = new AbortController();
  const run = vi.fn().mockRejectedValueOnce(lost).mockRejectedValueOnce(lost).mockRejectedValueOnce(new WorkspaceToolError("NOT_FOUND", "No such session.")).mockImplementationOnce(() => { stop.abort(); throw lost; });
  const host = backend({ run, fault }), send = { operation: "message.send", input: { sessionId: "s", text: "go" }, requestId: "one" };
  expect(await executeWorkspaceTool(host, send)).toMatchObject({ ok: false, error: { code: "OUTCOME_UNKNOWN" } });
  expect(await executeWorkspaceTool(host, { operation: "session.status", input: { sessionId: "s" } })).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(await executeWorkspaceTool(host, send)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  // The turn is over: nothing failed.
  expect(await executeWorkspaceTool(host, send, stop.signal)).toMatchObject({ ok: false });
  expect(await executeWorkspaceTool(host, { operation: "no.such", input: {} })).toMatchObject({ ok: false, error: { code: "USAGE" } });
  expect(run).toHaveBeenCalledTimes(4);
  expect(fault.mock.calls).toEqual([["message.send", lost], ["session.status", lost]]);
});

describe("tools for another computer", () => {
  it("say nothing about other computers to anyone who has none", async () => {
    const host = backend(), told = JSON.stringify([workspaceToolDefinitions, await executeWorkspaceTool(host, { operation: "catalog" }), await executeWorkspaceTool(host, { operation: "catalog", input: { name: "session.create" } })]);
    expect(told).not.toMatch(/computer/i);
    for (const request of [{ operation: "computer.list" }, { operation: "catalog", input: { name: "computer.list" } }, { operation: "session.create", input: start, requestId: "one" }])
      expect(await executeWorkspaceTool(host, request)).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(host.run).not.toHaveBeenCalled();
  });

  it("name the list and the start there once the person has one, and leave the rest as it was", async () => {
    const elsewhere = vi.fn(async () => ({ items: [], hasMore: false })), host = backend({ elsewhere });
    const catalog = async (on: WorkspaceBackend) => { const reply = await executeWorkspaceTool(on, { operation: "catalog" }); return reply.ok ? (reply.data as { operations: { name: string; description: string }[] }).operations : []; };
    const plain = await catalog(backend()), more = await catalog(host), others = (rows: typeof plain) => rows.filter(row => row.name !== "session.wait");
    expect(others(more).slice(0, plain.length - 1)).toEqual(others(plain));
    expect(more.slice(plain.length).map(row => row.name)).toEqual(["computer.list", "session.create"]);
    // An agent chooses a tool by its description, before it knows any operation.
    for (const { description } of [...elsewhereToolDefinitions, ...handedOverToolDefinitions]) expect(description).toMatch(/when the person asks for it: computer\.list names their other computers.* session\.create/);
    expect(await executeWorkspaceTool(host, { operation: "computer.list" })).toMatchObject({ ok: true, data: { items: [] } });
    // A connected computer has only sessions elsewhere.
    const waits = (rows: typeof plain) => rows.find(row => row.name === "session.wait")!.description, here = waits(plain), there = "Waits until that work is over, at most ten minutes.";
    expect(here).not.toMatch(/over|ten minutes/);
    expect([waits(more), waits(await catalog(backend({ elsewhere, only: HANDED_OVER_OPERATIONS })))]).toEqual([`${here} In another place: ${there}`, there]);
  });

  it("name another Cloud workspace first to an agent in Cloud, and computers only where the person has one", async () => {
    const says = async (extra: Partial<WorkspaceBackend>) => JSON.stringify(await executeWorkspaceTool(backend({ placement: "cloud", ...extra }), { operation: "catalog" }));
    const way = /when the person asks for it.* repository\.list, workspace\.create.* session\.create/;
    for (const computers of [false, true]) {
      const told = [...cloudToolDefinitions(computers).map(tool => tool.description), cloudBrief("zeros_workspace", computers)];
      for (const words of told) { expect(words).toMatch(way); expect(words.includes("computer.list")).toBe(computers); }
      expect(cloudToolDefinitions(computers)[1]!.inputSchema.properties.operation).toEqual({ type: "string", enum: expect.arrayContaining(["workspace.create", ...(computers ? ["computer.list"] : [])]) });
    }
    expect(JSON.stringify([cloudToolDefinitions(false), cloudBrief("zeros_workspace", false), await says({})])).not.toMatch(/computer/i);
    // Cloud isn't in that list there, so it doesn't say that it might be.
    expect(await says({ elsewhere: vi.fn() })).toMatch(/For another Cloud workspace use repository\.list and workspace\.create instead/);
    expect(await says({ elsewhere: vi.fn() })).not.toMatch(/and Cloud where|or in Cloud/);
  });

  it("wait for a session there until its work is over, whatever number the agent names", async () => {
    const status = (state: WorkspaceStatus["state"]) => ({ sessionId: "s", state, revision: "1", stream: "s" });
    expect((["idle", "error", "archived", "needs_answer", "working"] as const).map(state => elsewhereWaited(status(state)))).toEqual([
      { ...status("idle"), timedOut: false }, { ...status("error"), timedOut: false }, { ...status("archived"), timedOut: false },
      { ...status("needs_answer"), timedOut: true, note: "The person has to answer a question there first. Tell them so, then wait again." },
      { ...status("working"), timedOut: true, note: "It still works. Wait again, or tell the person that it goes on without you." }]);
    expect(elsewhereWaited(status("working"), true).note).toBe("It still works. Wait again, or end your turn: you'll be told when it's done.");
    expect([elsewhereWaited(status("idle"), true), elsewhereWaited(status("needs_answer"), true)]).toEqual([elsewhereWaited(status("idle")), elsewhereWaited(status("needs_answer"))]);
    expect(elsewhereWaited({ ...status("working"), note: ELSEWHERE_QUEUED })).toMatchObject({ timedOut: true, note: ELSEWHERE_QUEUED });
    const run = vi.fn(async (_action: unknown) => elsewhereWaited(status("needs_answer"))), host = backend({ run }), wait = (sessionId: string, timeoutMs?: number) => executeWorkspaceTool(host, { operation: "session.wait", input: { sessionId, timeoutMs } });
    for (const sessionId of [remoteScopedId({ hostId: COMPUTER, workspaceId: COMPUTER }, "there"), "cloud:ws:there"]) expect(await wait(sessionId, 600_000), sessionId).toMatchObject({ ok: true, data: { timedOut: true, note: expect.stringContaining("Tell them so") } });
    expect(await wait("here", 600_000)).toMatchObject({ ok: false, error: { code: "USAGE" } });
    await wait("here", 7);
    expect(run.mock.calls.map(([action]) => (action as unknown as { input: object }).input)).toMatchObject([{ timeoutMs: 25_000 }, { timeoutMs: 25_000 }, { sessionId: "here", timeoutMs: 7 }]);
  });

  it("say after a start or a message there how its answer is heard, and nothing of it for a session here", async () => {
    const there = remoteScopedId({ hostId: COMPUTER, workspaceId: COMPUTER }, "there"), row = { sessionId: there, workspaceId: COMPUTER, name: "n", agent: "claude", link: null };
    const sent = (delivery: string) => vi.fn(async () => ({ sessionId: there, messageId: "m", delivery })), note = async (host: WorkspaceBackend, operation: string, input: object) => {
      const reply = await executeWorkspaceTool(host, { operation, input, requestId: "one" });
      return reply.ok ? (reply.data as { note?: string }).note : reply.error;
    };
    expect(ELSEWHERE_BEGUN).toMatch(/session\.wait.* message\.list/);
    expect(await note(backend({ elsewhere: vi.fn(async () => row) }), "session.create", start)).toBe(ELSEWHERE_BEGUN);
    expect(await note(backend({ elsewhere: vi.fn(async () => ({ ...row, note: "Its own word." })) }), "session.create", start)).toBe("Its own word.");
    for (const sessionId of [there, "cloud:ws:there"]) expect(await note(backend({ run: sent("delivered") }), "message.send", { sessionId, text: "go" }), sessionId).toBe(ELSEWHERE_BEGUN);
    expect(await note(backend({ run: sent("queued") }), "message.send", { sessionId: there, text: "go" })).toBe(ELSEWHERE_QUEUED);
    expect(await note(backend({ run: sent("queued") }), "message.send", { sessionId: "here", text: "go" })).toBeUndefined();
    expect(await note(backend(), "session.create", { workspaceId: "ws", agent: "claude", text: "go" })).toBeUndefined();
  });

  it("take a start there only with what it needs, and never send it here", async () => {
    const elsewhere = vi.fn(async () => ({ sessionId: "remote:x", workspaceId: null, name: "n", agent: "claude", link: null, note: ELSEWHERE_QUEUED })), host = backend({ elsewhere });
    expect(await create(host, start)).toMatchObject({ ok: true, data: { sessionId: "remote:x", note: ELSEWHERE_QUEUED } });
    expect(elsewhere).toHaveBeenCalledWith({ operation: "session.create", input: start, requestId: "one" }, undefined);
    for (const input of [{ ...start, computer: "Server" }, { ...start, urgent: true }, { ...start, workspaceId: "w", baseBranch: "main" }, { ...start, repository: undefined }]) expect(await create(host, input)).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await executeWorkspaceTool(host, { operation: "session.create", input: start })).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await create(backend({ elsewhere, writable: false }), start)).toMatchObject({ ok: false, error: { code: "MODE_FORBIDS" } });
    expect(elsewhere).toHaveBeenCalledTimes(1); expect(host.run).not.toHaveBeenCalled();
    expect(await create(host, { workspaceId: "ws", agent: "claude", text: "Here" })).toMatchObject({ ok: true });
    expect(host.run).toHaveBeenCalledTimes(1);
  });
});
