// People on one computer whose agent is a stand-in that asks when the test says so.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionOption, RequestPermissionRequest, SessionUpdate } from "@zeros/protocol/agent-events";
import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { afterEach, expect, vi } from "vitest";
import type { HostAgentInventory } from "../agent-inventory";
import type { HostSessionEvents, HostSessionGateway, HostSessionOpen } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";
import { RealHostEnginePort } from "../engine-port";
import { peopleOnOneHost } from "./people-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const ONCE: PermissionOption[] = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];

/** Ada has the full terminal on this computer and Ben hasn't. Their agent's program is a stand-in that asks when the test says so. */
export async function agentWorld(names: readonly ("ada" | "ben")[] = ["ada", "ben"]) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "host-modes-"))), executable = path.join(dir, "claude");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const runtime = { provider: "claude", source: "installed", executable, sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"), version: "2.1.341" } as const;
  const list = async (): Promise<RemoteAgentsList> => ({ checkedAt: 1, agents: [{ provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [] }] });
  const opened: HostSessionOpen[] = [], answers: unknown[] = [], modes: string[] = [], steered: string[] = [], told: string[] = [], running = new Map<string, (reason: "end_turn" | "cancelled") => void>();
  let events!: HostSessionEvents;
  const gateway: HostSessionGateway = {
    newSession: async (_agent, input) => { opened.push(input); const sessionId = randomUUID(); input.onExecutionCreated?.(sessionId); return { sessionId }; },
    loadSession: async () => { throw new Error("no binding"); },
    prompt: (_agent, id, prompt) => { told.push((prompt[0] as { text: string }).text); return new Promise(resolve => running.set(id, stopReason => resolve({ stopReason }))); },
    cancel: async (_agent, id) => running.get(id)?.("cancelled"), endSession: async () => {},
    answerPermission: (_id, response) => { answers.push(response); return true; }, answerQuestion: () => true,
    steer: async (_agent, id, prompt) => { steered.push(id); told.push((prompt[0] as { text: string }).text); return "steered" as never; },
    setMode: async (_agent, _id, modeId) => { modes.push(modeId); }, setModel: async () => {}, updateConfig: async () => {}, currentAgentInitialize: async () => null, dispose: async () => {},
  };
  const w = await peopleOnOneHost(names, clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, null, undefined, undefined, undefined,
      { list, runtime: () => runtime } as unknown as HostAgentInventory, { gateway: input => { events = input.events; return gateway; }, tripwire: new CredentialTripwire(() => {}) }),
  });
  const rights = async (change: { ada?: boolean; ben?: boolean } = {}) => {
    w.plane.publish({ members: names.map(name => w.member(name, { fullTerminal: change[name] ?? name === "ada" })) });
    await w.heard();
  };
  await rights();
  w.db.prepare("INSERT INTO host_device_consents VALUES (?, 'full-terminal', 1, 0)").run(w.principals.ada.controllerId);
  type Name = "ada" | "ben";
  const chat = async (name: Name, workspaceId: string) => { const chatId = randomUUID(); await w.must(w.operate(name, "chats.upsert", workspaceId, { chat: { chatId, agentId: "claude" } })); return chatId; };
  const choice = async (name: Name, workspaceId: string, chatId: string) => (await w.must<{ choice: { modeId: string | null } }>(w.read(name, "chats.queue", workspaceId, { chatId, includeChoice: true }))).choice.modeId;
  const setMode = (name: Name, workspaceId: string, chatId: string, modeId: string) => w.operate(name, "AGENT_SET_MODE", workspaceId, { chatId, modeId });
  const start = async (name: Name, workspaceId: string, chatId: string) => {
    const before = running.size;
    await w.must(w.operate(name, "AGENT_PROMPT", workspaceId, { chatId, prompt: "go" }));
    await vi.waitFor(() => expect(running.size).toBeGreaterThan(before), { timeout: 5_000 });
    return [...running.keys()].at(-1)!;
  };
  const ask = (sessionId: string, more: Partial<RequestPermissionRequest> = {}) => events.onPermissionRequest("claude", randomUUID(),
    { sessionId, toolCall: { toolCallId: "tool", title: "Bash", kind: "other", rawInput: { command: "npm test" } }, options: ONCE, ...more } as RequestPermissionRequest);
  const waiting = async (name: Name) => (await w.must<{ requests: { title: string; turnId: string }[] }>(w.services.adapter.pendingRequests(w.principals[name]) as never)).requests;
  const offered = async (name: Name) => (await w.must<RemoteAgentsList>(w.read(name, "agents.list", undefined, {}))).agents[0]!.permissionModes!.map(mode => mode.name);
  const starts = async (name: Name) => (await w.must<RemoteAgentsList>(w.read(name, "agents.list", undefined, {}))).agents[0]!.startModeId ?? null;
  const update = (sessionId: string, change: SessionUpdate) => events.onSessionUpdate("claude", { sessionId, update: change });
  return { ...w, update, starts, steered, told, opened, answers, modes, running, rights, chat, choice, setMode, start, ask, waiting, offered };
}
