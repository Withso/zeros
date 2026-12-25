import { describe, expect, it, vi } from "vitest";
import { elsewhereToolDefinitions, executeWorkspaceTool, handedOverToolDefinitions, workspaceToolDefinitions, type WorkspaceBackend } from "../workspace-tools";

const COMPUTER = "44444444-4444-4444-8444-444444444444";
const backend = (extra: Partial<WorkspaceBackend> = {}): WorkspaceBackend => ({ placement: "local", writable: true, sessionId: "me", workspaceId: "ws", run: vi.fn(async () => ({ sessionId: "s", workspaceId: "ws", name: "n", agent: "claude", link: "l" })), ...extra });
const start = { computer: COMPUTER, repository: "web", agent: "claude", text: "Run the tests" };
const create = (host: WorkspaceBackend, input: object, requestId: string | undefined = "one") => executeWorkspaceTool(host, { operation: "session.create", input, ...(requestId ? { requestId } : {}) });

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
    const catalog = async (on: WorkspaceBackend) => { const reply = await executeWorkspaceTool(on, { operation: "catalog" }); return reply.ok ? (reply.data as { operations: { name: string }[] }).operations : []; };
    const plain = await catalog(backend()), more = await catalog(host);
    expect(more.slice(0, plain.length)).toEqual(plain);
    expect(more.slice(plain.length).map(row => row.name)).toEqual(["computer.list", "session.create"]);
    // An agent chooses a tool by its description, before it knows any operation.
    for (const { description } of [...elsewhereToolDefinitions, ...handedOverToolDefinitions]) expect(description).toMatch(/when the person asks for it: computer\.list names their other computers.* session\.create/);
    expect(await executeWorkspaceTool(host, { operation: "computer.list" })).toMatchObject({ ok: true, data: { items: [] } });
  });

  it("take a start there only with what it needs, and never send it here", async () => {
    const elsewhere = vi.fn(async () => ({ sessionId: "remote:x", workspaceId: null, name: "n", agent: "claude", link: null })), host = backend({ elsewhere });
    expect(await create(host, start)).toMatchObject({ ok: true, data: { sessionId: "remote:x" } });
    expect(elsewhere).toHaveBeenCalledWith({ operation: "session.create", input: start, requestId: "one" }, undefined);
    for (const input of [{ ...start, computer: "Server" }, { ...start, urgent: true }, { ...start, workspaceId: "w", baseBranch: "main" }, { ...start, repository: undefined }]) expect(await create(host, input)).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await executeWorkspaceTool(host, { operation: "session.create", input: start })).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(await create(backend({ elsewhere, writable: false }), start)).toMatchObject({ ok: false, error: { code: "MODE_FORBIDS" } });
    expect(elsewhere).toHaveBeenCalledTimes(1); expect(host.run).not.toHaveBeenCalled();
    expect(await create(host, { workspaceId: "ws", agent: "claude", text: "Here" })).toMatchObject({ ok: true });
    expect(host.run).toHaveBeenCalledTimes(1);
  });
});
