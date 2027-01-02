import { describe, expect, it, vi } from "vitest";
import { decodeStoredAgentMessage } from "../agent-messages";
import { automationOperations } from "../automations";
import { cloudToolDefinitions, elsewhereToolDefinitions, executeWorkspaceTool, handedOverToolDefinitions, workspaceToolDefinitions, type WorkspaceBackend } from "../workspace-tools";

const backend = (extra: Partial<WorkspaceBackend> = {}): WorkspaceBackend => ({ placement: "local", writable: true, sessionId: "me", workspaceId: "ws", run: vi.fn(async () => ({})), ...extra });
const catalog = async (host: WorkspaceBackend) => {
  const reply = await executeWorkspaceTool(host, { operation: "catalog" });
  if (!reply.ok) throw new Error(reply.error.message);
  return (reply.data as { operations: { name: string; available: boolean; requestId: boolean }[] }).operations;
};

describe("Automations in the tool catalog", () => {
  it.each(["local", "cloud"] as const)("are unknown to an agent of a %s session where they are off", async placement => {
    const host = backend({ placement, elsewhere: vi.fn() });
    const told = JSON.stringify([workspaceToolDefinitions, elsewhereToolDefinitions, handedOverToolDefinitions, cloudToolDefinitions(true), await catalog(host)]);
    expect(told).not.toMatch(/automation/i);
    for (const name of Object.keys(automationOperations))
      expect(await executeWorkspaceTool(host, { operation: name, input: {} })).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(host.run).not.toHaveBeenCalled();
  });

  it("stand after all others where they are on, and only read where the session may only read", async () => {
    const plain = await catalog(backend()), more = await catalog(backend({ automations: vi.fn() }));
    expect(more.slice(0, plain.length)).toEqual(plain);
    expect(more.slice(plain.length).map(row => row.name)).toEqual(Object.keys(automationOperations));
    const readOnly = (await catalog(backend({ writable: false, automations: vi.fn() }))).slice(plain.length);
    expect(readOnly.filter(row => row.available).map(row => row.name)).toEqual(["automation.list", "automation.get", "automation.options", "automation.check", "automation.runs"]);
  });
});

it("keeps who sent an automation's message, and shows no row whose sender has no name", () => {
  const automation = { automationId: "au_1", runId: "ru_1", name: "Release notes", startedBy: "schedule", at: "2026-12-30T16:20:00Z", late: false, event: null, asker: null };
  const message = { id: "m1", kind: "text", role: "user", text: "Add one line", createdAt: 1, automation };
  const stored = (payload: object) => decodeStoredAgentMessage({ msgId: "m1", kind: "text", createdAt: 1, payload: JSON.stringify(payload) });
  expect(stored(message)).toEqual(message);
  expect(stored({ ...message, automation: { runId: "ru_1" } })).toMatchObject({ id: "m1", kind: "unknown" });
});
