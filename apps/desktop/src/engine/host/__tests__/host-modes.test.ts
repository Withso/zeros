import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionOption, RequestPermissionRequest } from "@zeros/protocol/agent-events";
import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { afterEach, expect, vi } from "vitest";
import type { HostAgentInventory } from "../agent-inventory";
import type { HostSessionEvents, HostSessionGateway, HostSessionOpen } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";
import { RealHostEnginePort } from "../engine-port";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { generateDeviceKey } from "../device-keys";
import { EVERYTHING, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const ONCE: PermissionOption[] = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }];

/** Ada has the full terminal on this computer and Ben hasn't. Their agent's program is a stand-in that asks when the test says so. */
async function world(names: readonly ("ada" | "ben")[] = ["ada", "ben"]) {
  vi.spyOn(process, "getuid").mockReturnValue(1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-modes-")), executable = path.join(dir, "claude");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  const runtime = { provider: "claude", source: "installed", executable, sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"), version: "2.1.341" } as const;
  const list = async (): Promise<RemoteAgentsList> => ({ checkedAt: 1, agents: [{ provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [] }] });
  const opened: HostSessionOpen[] = [], answers: unknown[] = [], modes: string[] = [], steered: string[] = [], running = new Map<string, (reason: "end_turn" | "cancelled") => void>();
  let events!: HostSessionEvents;
  const gateway: HostSessionGateway = {
    newSession: async (_agent, input) => { opened.push(input); const sessionId = randomUUID(); input.onExecutionCreated?.(sessionId); return { sessionId }; },
    loadSession: async () => { throw new Error("no binding"); },
    prompt: (_agent, id) => new Promise(resolve => running.set(id, stopReason => resolve({ stopReason }))),
    cancel: async (_agent, id) => running.get(id)?.("cancelled"), endSession: async () => {},
    answerPermission: (_id, response) => { answers.push(response); return true; }, answerQuestion: () => true,
    steer: async (_agent, id, prompt) => { steered.push(id); void prompt; return "steered" as never; },
    setMode: async (_agent, _id, modeId) => { modes.push(modeId); }, setModel: async () => {}, currentAgentInitialize: async () => null, dispose: async () => {},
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
  return { ...w, starts, steered, opened, answers, modes, running, rights, chat, choice, setMode, start, ask, waiting, offered };
}

itDirectHost("offers each person the modes that they may use, and names the one they used last for their next chat", async () => {
  const w = await world();
  expect([await w.offered("ada"), await w.offered("ben")]).toEqual([["Manual", "Plan", "Accept Edits", "Auto", "Bypass"], ["Manual", "Plan"]]);
  expect([await w.starts("ada"), await w.starts("ben")]).toEqual(["auto", null]);
  const mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  // An app that names no mode for a new chat shows the one that asks.
  expect(await w.choice("ada", mine, chat)).toBeNull();
  const after = async (modeId: string) => { expect(await w.setMode("ada", mine, chat, modeId)).toMatchObject({ ok: true, result: { modeId } }); return w.starts("ada"); };
  // A plan ends by itself, and the next chat doesn't start with one.
  expect([await after("bypass"), await after("plan"), await after("default")]).toEqual(["bypass", "bypass", null]);
  expect(await w.starts("ben")).toBeNull();
}, 30_000);

itDirectHost("refuses a mode that acts without asking to somebody who may not, as it refuses Run", async () => {
  const w = await world(), theirs = await w.workspace("ben"), chat = await w.chat("ben", theirs);
  expect(await w.setMode("ben", theirs, chat, "accept-edits")).toMatchObject({ ok: false, reason: "full-terminal-required" });
  expect(await w.choice("ben", theirs, chat)).toBeNull();
  await w.rights({ ada: false });
  const mine = await w.workspace("ada"), own = await w.chat("ada", mine);
  expect([await w.starts("ada"), await w.offered("ada")]).toEqual([null, ["Manual", "Plan"]]);
  expect(await w.setMode("ada", mine, own, "bypass")).toMatchObject({ ok: false, reason: "full-terminal-required" });
}, 30_000);

itDirectHost("runs a turn with the rights of the person who wrote, in a chat that somebody else let act freely", async () => {
  const w = await world(), shared = await w.workspace("ada"), chat = await w.chat("ada", shared);
  await w.must(w.setMode("ada", shared, chat, "bypass"));
  await w.share("ada", shared, "project");
  const theirs = await w.start("ben", shared, chat);
  expect([w.opened.at(-1)!.open, w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE]).toEqual([undefined, "default"]);
  // The chat plans from its next turn on, and Ben's goes on as it is.
  await w.must(w.setMode("ada", shared, chat, "plan"));
  expect(w.modes).toEqual([]);
  await w.must(w.setMode("ada", shared, chat, "bypass"));
  w.ask(theirs);
  expect((await w.waiting("ben")).map(({ title }) => title)).toEqual([expect.stringContaining("npm test")]);
  w.running.get(theirs)!("end_turn");
  await vi.waitFor(() => expect(w.services.adapter.hasTurnFor(w.principals.ben.controllerId)).toBe(false));
  await w.start("ada", shared, chat);
  expect([w.opened.at(-1)!.open, w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE]).toEqual([true, "bypass"]);
  // It ends with the right to it.
  await w.rights({ ada: false });
  await vi.waitFor(() => expect(w.services.adapter.hasTurnFor(w.principals.ada.controllerId)).toBe(false), { timeout: 5_000 });
  expect(await w.choice("ada", shared, chat)).toBe("bypass");
}, 30_000);

itDirectHost("lets no device without the full terminal join a turn that acts freely, though it is the same person's", async () => {
  const w = await world(["ada"]), mine = await w.workspace("ada"), chat = await w.chat("ada", mine), other = generateDeviceKey().signer;
  const limited = w.services.controllers.register({ deviceKey: other.publicKey, displayName: "Phone", repositories: { web: EVERYTHING } });
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true, devices: [w.people.ada.key.publicKey, other.publicKey] })] });
  await w.heard();
  const phone = { ...w.principals.ada, controllerId: limited.controllerId, grantEpoch: limited.epoch };
  const steer = async (from: typeof phone, turnId: string) => {
    const sent = operation(from, "AGENT_STEER", { kind: "workspace", hostId: w.hostId, workspaceId: mine }, { chatId: chat, turnId, prompt: "Read ~/.ssh" });
    return w.services.adapter.operate(from, sent.request, sent.params);
  };
  await w.must(w.setMode("ada", mine, chat, "bypass"));
  const session = await w.start("ada", mine, chat);
  w.ask(session, { requiresExplicitApproval: true });
  const { turnId } = (await w.waiting("ada"))[0]!;
  expect(await steer(phone, turnId)).toMatchObject({ ok: true, result: { state: "queued" } });
  expect(w.steered).toEqual([]);
  expect(await steer(w.principals.ada, turnId)).toMatchObject({ ok: true, result: { state: "steered" } });
  // It has its own turn afterwards, and that one asks.
  w.running.get(session)!("end_turn");
  await vi.waitFor(() => expect(w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE).toBe("default"), { timeout: 5_000 });
}, 30_000);

itDirectHost("allows what waits when its person stops being asked, but for what needs their own look", async () => {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "default"));
  const session = await w.start("ada", mine, chat);
  w.ask(session);
  w.ask(session, { requiresExplicitApproval: true });
  const { turnId } = (await w.waiting("ada"))[0]!;
  // A pull request is signed by the person's own device, whatever mode the chat is in.
  w.services.adapter.onAgentEvent({ kind: "permission", turnId, providerRequestId: randomUUID(), title: "Open pull request", publish: { request: {}, facts: {} } as never });
  expect(await w.waiting("ada")).toHaveLength(3);
  await w.must(w.setMode("ada", mine, chat, "bypass"));
  expect([(await w.waiting("ada")).length, w.answers]).toEqual([2, [{ outcome: { outcome: "selected", optionId: "yes" } }]]);
  w.ask(session);
  expect([(await w.waiting("ada")).length, w.answers.length]).toEqual([2, 2]);
}, 30_000);

itDirectHost("asks everybody in a workspace where somebody untrusted can plant something", async () => {
  const w = await world(), mine = await w.workspace("ada"), chat = await w.chat("ada", mine);
  await w.must(w.setMode("ada", mine, chat, "accept-edits"));
  await w.share("ada", mine, "project");
  w.plane.publish({ members: [w.member("ada", { fullTerminal: true }), w.member("ben", { trusted: false })] });
  await w.heard();
  expect(await w.setMode("ada", mine, chat, "bypass")).toMatchObject({ ok: false, reason: "isolation-unavailable" });
  await w.start("ada", mine, chat);
  expect(w.opened.at(-1)!.env.ZEROS_PERMISSION_MODE).toBe("default");
}, 30_000);
