import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalRemoteOperationInput,
  REMOTE_OPERATIONS,
  RemoteGrantSchema,
  type RemoteDestination,
  type RemoteEventScope,
  type RemoteGrant,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import type Database from "better-sqlite3";
import { HostAdapter, HOST_IMPLEMENTED_OPERATIONS, type HostEnginePort, type HostChatView, type RemoteHostEvent } from "../adapter";
import { HostWorkspaceBindings } from "../bindings";
import { FixtureProvider } from "../fixture-provider";
import { openHostStateDb } from "../host-db";
import { HostReceiptLedger } from "../receipt-ledger";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = uuid(1), PROFILE = uuid(2), ME = uuid(3), OTHER = uuid(4);
const NOW = 1_800_000_000_000;
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");
const me: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: ME, grantEpoch: 1 };
const other: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: OTHER, grantEpoch: 1 };

const grantFor = (controllerId: string, repositories: RemoteGrant["repositories"], change: Partial<RemoteGrant> = {}) =>
  RemoteGrantSchema.parse({ hostId: HOST, profileId: PROFILE, controllerId, epoch: 1, issuedAt: NOW - 1000, repositories, ...change });

const ALL: RemoteGrant["repositories"][string] = ["read", "create-workspace", "run-agent"];

/** An in-memory engine whose agent is the fixture provider. */
class FakePort implements HostEnginePort {
  calls: string[] = [];
  workspaces = new Map<string, { repositoryId: string; branch: string }>();
  chats = new Map<string, HostChatView & { native: string }>();
  provider: FixtureProvider;
  private next = 0;
  constructor(onEvent: (event: Parameters<HostAdapter["onAgentEvent"]>[0]) => void) {
    this.provider = new FixtureProvider(event => {
      if (event.kind === "text") onEvent({ kind: "text", turnId: event.turnId, text: event.text });
      else if (event.kind === "done") onEvent({ kind: "done", turnId: event.turnId, stopReason: event.stopReason });
      else if (event.kind === "permission") onEvent({ kind: "permission", turnId: event.turnId, providerRequestId: event.requestId, title: event.title });
      else onEvent({ kind: "question", turnId: event.turnId, providerRequestId: event.requestId, prompt: event.prompt });
    });
  }
  async createWorkspace(input: { repositoryId: string; baseBranch?: string }) {
    this.calls.push("createWorkspace");
    this.next += 1;
    const nativeWorkspaceId = `ws_${(0xabc000 + this.next).toString(16)}-task-${this.next}`;
    this.workspaces.set(nativeWorkspaceId, { repositoryId: input.repositoryId, branch: `task-${this.next}` });
    return { nativeWorkspaceId };
  }
  async getWorkspace(native: string) {
    this.calls.push("getWorkspace");
    const found = this.workspaces.get(native);
    // Extra host-only fields must never reach a controller.
    return found ? { branch: found.branch, title: null, status: "ready", worktreePath: `/Users/me/zeros/workspaces/${native}`, id: native } as never : null;
  }
  async chatWorkspace(chatId: string) {
    return this.chats.get(chatId)?.native ?? null;
  }
  async listChats(native: string) {
    this.calls.push("listChats");
    return [...this.chats.values()].filter(chat => chat.native === native)
      .map(chat => ({ ...chat, folder: `/Users/me/zeros/workspaces/${native}` }) as never);
  }
  async upsertChat(native: string, chat: { chatId: string; title?: string; agentId?: string }) {
    this.calls.push("upsertChat");
    const row = { chatId: chat.chatId, title: chat.title ?? null, agentId: chat.agentId ?? "fixture", updatedAt: NOW, native };
    this.chats.set(chat.chatId, row);
    return { ...row, folder: `/Users/me/${native}` } as never;
  }
  async startTurn(input: { chatId: string; turnId: string; prompt: string }) {
    this.calls.push("startTurn");
    this.provider.start({ sessionId: input.chatId, turnId: input.turnId, prompt: input.prompt });
  }
  async cancelTurn(input: { chatId: string }) {
    this.calls.push("cancelTurn");
    return { cancelled: this.provider.cancel(input.chatId) };
  }
  async answer(input: { providerRequestId: string; kind: "permission" | "question" }) {
    this.calls.push("answer");
    return this.provider.answer(input.providerRequestId, input.kind);
  }
}

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(grants: Record<string, RemoteGrant | undefined> = { [ME]: grantFor(ME, { web: ALL }) }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-adapter-"));
  dirs.push(dir);
  const bootId = randomUUID();
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId, now: () => NOW });
  handles.push(db);
  const ledger = new HostReceiptLedger(db, bootId);
  const bindings = new HostWorkspaceBindings(db, () => NOW);
  const events: Array<{ scope: RemoteEventScope; event: RemoteHostEvent }> = [];
  const sink: { adapter?: HostAdapter } = {};
  const port = new FakePort(event => sink.adapter?.onAgentEvent(event));
  const adapter = sink.adapter = new HostAdapter({
    hostId: HOST, profileId: PROFILE, ledger, bindings, port,
    grant: controllerId => grants[controllerId], publish: (scope, event) => events.push({ scope, event }),
    digest: sha256, now: () => NOW,
  });
  return { adapter, port, bindings, ledger, events, grants, db };
}

let ops = 100;
function request(operation: string, destination: RemoteDestination, params: unknown, principal = me, operationId = uuid(ops++)) {
  const unsigned = { operationId, principal, destination, operation };
  return { input: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)) }, params };
}

const repo = (repositoryId = "web"): RemoteDestination => ({ kind: "repository", hostId: HOST, repositoryId });
const ws = (workspaceId: string): RemoteDestination => ({ kind: "workspace", hostId: HOST, workspaceId });

async function createWorkspace(host: ReturnType<typeof setup>, repositoryId = "web") {
  const { input, params } = request("workspace.create", repo(repositoryId), { baseBranch: "main" });
  const result = await host.adapter.operate(me, input, params);
  if (!result.ok) throw new Error(`create failed: ${result.reason}`);
  return (result.result as { workspaceId: string }).workspaceId;
}

async function createChat(host: ReturnType<typeof setup>, workspaceId: string, chatId = randomUUID()) {
  const { input, params } = request("chats.upsert", ws(workspaceId), { chat: { chatId, title: "Hello" } });
  const result = await host.adapter.operate(me, input, params);
  if (!result.ok) throw new Error(`chat failed: ${result.reason}`);
  return chatId;
}

const NATIVE_OR_PATH = /ws_[0-9a-f]{6}|\/Users\/|worktree|folder/;

describe("host adapter", () => {
  it("serves exactly the narrow proof and denies every other registered operation without touching the engine", async () => {
    expect(HOST_IMPLEMENTED_OPERATIONS).toEqual([
      "AGENT_CANCEL", "AGENT_PROMPT", "chats.list", "chats.upsert", "workspace.create", "workspace.get", "workspace.list",
    ]);
    for (const name of HOST_IMPLEMENTED_OPERATIONS) expect(Object.hasOwn(REMOTE_OPERATIONS, name)).toBe(true);
    const host = setup();
    const workspaceId = await createWorkspace(host);
    host.port.calls = [];
    for (const name of Object.keys(REMOTE_OPERATIONS).filter(name => !HOST_IMPLEMENTED_OPERATIONS.includes(name))) {
      const destination = REMOTE_OPERATIONS[name] === "create-workspace" ? repo() : ws(workspaceId);
      const { input, params } = request(name, destination, {});
      expect(await host.adapter.operate(me, input, params), name).toEqual({ ok: false, reason: "not-available" });
      expect(await host.adapter.read(me, { principal: me, operation: name, destination, params: {} }), name)
        .toEqual({ ok: false, reason: "not-available" });
    }
    const { input, params } = request("fs.listDir", ws(workspaceId), {});
    expect(await host.adapter.operate(me, input, params)).toEqual({ ok: false, reason: "unknown-operation" });
    expect(host.port.calls).toEqual([]);
  });

  it("refuses params outside each operation's whitelist before a receipt is claimed", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    host.port.calls = [];
    const cases: Array<[string, RemoteDestination, unknown]> = [
      ["workspace.create", repo(), { repoRoot: "/Users/me/web" }],
      ["workspace.create", repo(), { baseBranch: "--upload-pack=x" }],
      ["workspace.create", repo(), { agentId: "claude" }],
      ["chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID(), folder: "/Users/me/web" } }],
      ["chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID().toUpperCase() } }],
      ["AGENT_PROMPT", ws(workspaceId), { chatId: randomUUID(), prompt: "hi", workspaceId: "ws_abc123-web" }],
      ["AGENT_PROMPT", ws(workspaceId), { chatId: randomUUID(), prompt: "hi", cwd: "/Users/me/web" }],
      ["AGENT_CANCEL", ws(workspaceId), null],
    ];
    for (const [name, destination, params] of cases) {
      const operationId = randomUUID();
      const built = request(name, destination, params ?? {}, me, operationId);
      expect(await host.adapter.operate(me, built.input, params), name).toEqual({ ok: false, reason: "invalid-params" });
      expect(host.ledger.get(operationId)).toBeUndefined();
    }
    expect(host.port.calls).toEqual([]);
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId), params: { nativeWorkspaceId: "ws_abc123-web" } }))
      .toEqual({ ok: false, reason: "invalid-params" });
  });

  it("creates a workspace once, binds it, and replays the stored outcome for a retry", async () => {
    const host = setup();
    const built = request("workspace.create", repo(), { baseBranch: "main" });
    const first = await host.adapter.operate(me, built.input, built.params);
    expect(first.ok).toBe(true);
    const workspaceId = (first as { result: { workspaceId: string } }).result.workspaceId;
    expect(host.bindings.get(workspaceId)).toMatchObject({ repositoryId: "web", generation: 1 });
    const retry = await host.adapter.operate(me, built.input, built.params);
    expect(retry).toEqual({ ok: true, result: { workspaceId }, replayed: true });
    expect(host.port.calls.filter(call => call === "createWorkspace")).toHaveLength(1);
    expect(JSON.stringify([first, retry])).not.toMatch(NATIVE_OR_PATH);
  });

  it("starts an agent turn once for a retried operation id and refuses a changed payload", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const operationId = randomUUID();
    const built = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "fix it" }, me, operationId);
    const first = await host.adapter.operate(me, built.input, built.params);
    const retry = await host.adapter.operate(me, built.input, built.params);
    expect(first.ok && retry.ok).toBe(true);
    expect((retry as { replayed?: true }).replayed).toBe(true);
    expect(host.port.provider.invocations).toBe(1);
    const changed = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "something else" }, me, operationId);
    expect(await host.adapter.operate(me, changed.input, changed.params)).toEqual({ ok: false, reason: "payload-changed" });
    expect(host.port.provider.invocations).toBe(1);
  });

  it("derives the native workspace only from the binding and refuses a remap between claim and execute", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const binding = host.bindings.get(workspaceId)!;
    const built = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const realGet = host.bindings.get.bind(host.bindings);
    let reads = 0;
    vi.spyOn(host.bindings, "get").mockImplementation(id => {
      reads += 1;
      // The second read happens after the claim: remap the workspace in between.
      if (reads === 2) host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
      return realGet(id);
    });
    expect(await host.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "binding-changed" });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.provider.invocations).toBe(0);
  });

  it("refuses a chat that belongs to another workspace and stores the refusal", async () => {
    const host = setup();
    const first = await createWorkspace(host);
    const second = await createWorkspace(host);
    const chatId = await createChat(host, first);
    host.port.calls = [];
    const prompt = request("AGENT_PROMPT", ws(second), { chatId, prompt: "go" });
    const result = await host.adapter.operate(me, prompt.input, prompt.params);
    expect(result).toEqual({ ok: false, reason: "failed", error: { code: "chat-not-in-workspace", message: "That chat belongs to another workspace." } });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toEqual(result);
    const upsert = request("chats.upsert", ws(second), { chat: { chatId, title: "steal" } });
    expect(await host.adapter.operate(me, upsert.input, upsert.params)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    const cancel = request("AGENT_CANCEL", ws(second), { chatId });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.calls).not.toContain("upsertChat");
    expect(host.port.calls).not.toContain("cancelTurn");
  });

  it("lists only granted repositories' workspaces and only the workspace's own chats, without native ids or paths", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }), [OTHER]: grantFor(OTHER, { web: ["read"] }) });
    const web = await createWorkspace(host, "web");
    const api = await createWorkspace(host, "api");
    await createChat(host, web);
    const apiChat = await createChat(host, api);
    host.port.calls = [];
    const listed = await host.adapter.read(other, { principal: other, operation: "workspace.list", params: {} });
    expect(listed).toEqual({ ok: true, result: { workspaces: [{ workspaceId: web, branch: "task-1", title: null, status: "ready" }] } });
    expect(host.port.calls).toEqual(["getWorkspace"]);
    expect(await host.adapter.read(other, { principal: other, operation: "workspace.get", destination: ws(api) }))
      .toEqual({ ok: false, reason: "repository-not-granted" });
    expect(await host.adapter.read(other, { principal: other, operation: "chats.list", destination: ws(api) }))
      .toEqual({ ok: false, reason: "repository-not-granted" });
    const chats = await host.adapter.read(me, { principal: me, operation: "chats.list", destination: ws(api) });
    expect(chats).toEqual({ ok: true, result: { chats: [{ chatId: apiChat, title: "Hello", agentId: "fixture", updatedAt: NOW }] } });
    expect(JSON.stringify([listed, chats])).not.toMatch(NATIVE_OR_PATH);
  });

  it("delivers prompts to the turn owner only and answers them once", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ALL }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const started = await host.adapter.operate(me, prompt.input, prompt.params);
    const turnId = (started as { result: { turnId: string } }).result.turnId;
    const permission = host.events.find(entry => entry.event.kind === "permission")!;
    expect(permission.scope).toMatchObject({ kind: "permission", repositoryId: "web", turnOwnerId: ME });
    const { requestId, resolverEpoch } = permission.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    const answer = (principal: RemotePrincipal, change: Record<string, unknown> = {}) => ({
      principal,
      answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission", ...change },
      response: { decision: "allow" },
    });
    expect(await host.adapter.answer(other, answer(other))).toEqual({ ok: false, reason: "not-turn-owner" });
    expect(await host.adapter.answer(me, answer(other))).toEqual({ ok: false, reason: "identity-changed" });
    expect(await host.adapter.answer(me, { ...answer(me), response: { text: "x" } })).toEqual({ ok: false, reason: "wrong-kind" });
    expect(host.port.calls).not.toContain("answer");
    expect(await host.adapter.answer(me, answer(me))).toEqual({ ok: true, result: { answered: true } });
    expect(await host.adapter.answer(me, answer(me))).toEqual({ ok: false, reason: "wrong-request" });
    expect(host.events.some(entry => entry.event.kind === "question")).toBe(true);
    expect(JSON.stringify(host.events)).not.toMatch(NATIVE_OR_PATH);
    expect(JSON.stringify(host.events)).not.toContain("fixture-request");
  });

  it("refuses answers after the workspace is remapped", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    const { requestId } = host.events.find(entry => entry.event.kind === "permission")!.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    const binding = host.bindings.get(workspaceId)!;
    host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: false, reason: "binding-changed" });
  });

  it("refuses a revoked or missing grant for operations, reads and answers", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    const { requestId } = host.events.find(entry => entry.event.kind === "permission")!.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    host.grants[ME] = grantFor(ME, { web: ALL }, { revokedAt: NOW - 1 });
    host.port.calls = [];
    const again = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "again" });
    expect(await host.adapter.operate(me, again.input, again.params)).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId) })).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.list" })).toEqual({ ok: true, result: { workspaces: [] } });
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: false, reason: "revoked" });
    delete host.grants[ME];
    expect(await host.adapter.operate(me, again.input, again.params)).toEqual({ ok: false, reason: "revoked" });
    expect(host.port.calls).toEqual([]);
  });

  it("cancels a running fixture turn and refuses a session that is not this host's", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    await host.adapter.operate(me, prompt.input, prompt.params);
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toEqual({ ok: true, result: { cancelled: true } });
    expect(host.events.at(-1)?.event).toMatchObject({ kind: "done", stopReason: "cancelled", workspaceId, chatId });
    const stranger: RemotePrincipal = { ...me, profileId: uuid(99) };
    const foreign = request("chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID() } }, stranger);
    expect(await host.adapter.operate(stranger, foreign.input, foreign.params)).toEqual({ ok: false, reason: "wrong-host" });
  });
});
