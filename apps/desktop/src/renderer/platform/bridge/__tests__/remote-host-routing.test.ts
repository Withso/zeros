import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { REMOTE_UNAVAILABLE_MESSAGE } from "../cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import { activeRemoteHostBridge, RemoteHostBridge, RemoteRefusedError, remoteRequestTarget, type RemoteHistoryAction, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import { bridgeChatSummaries, bridgeChatTitleSeeds, bridgeChatTitleSeedsByOwner, bridgeGitDiff, bridgeWorkspaceGet } from "../workspace-bridge";
import { onRemoteRouterChange, remoteRouter, setRemoteRouter } from "../remote-router";
import { toast } from "../../../shared/ui/primitives/elements";
import { remoteMachines, connectMachine, disconnectMachine, startRemoteWorkspaces, type RemoteWorkspacesRuntime } from "../../../features/remote-hosts/remote-workspaces-sync";
import { pickedModel, sentChoice } from "../../../features/remote-hosts/offered-agents";
import { removingHere } from "../../../features/remote-hosts/access-notice";
import { askedToAddMachine, askToAddMachine } from "../../../features/settings/settings-navigation";
import { useWorkspaceStore } from "../../../state/workspace-store";
import type { BridgeMessage } from "../messages";

const listed = vi.hoisted(() => ({ drop: vi.fn() }));
vi.mock("../../../features/settings/machine-people-store", async original => ({ ...await original<object>(), dropHost: listed.drop }));

const HOST_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOST_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WS = "22222222-2222-4222-8222-222222222222";
const WS2 = "33333333-3333-4333-8333-333333333333";
const cloud: CloudWorkspaceTarget = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: WS };
const remoteKey = remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS });
const getWorkspace = { type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: remoteKey } };
const CHAT = "44444444-4444-4444-8444-444444444444";
const chatKey = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, CHAT);
const destination = { kind: "workspace", hostId: HOST_A, workspaceId: WS } as const;
const PAIRING = "a".repeat(32);

const scopeOf = (hostId: string, workspaceId: string) => ({
  placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId, chatId: workspaceId,
  hostId, profileId: CHAT, deviceId: CHAT, grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1",
});

const WINDOW_ENTRIES = [
  { seq: 1, turnId: CHAT, recordedAt: 1, kind: "user", text: "fix it" },
  { seq: 2, turnId: CHAT, recordedAt: 2, kind: "refused", capability: "edit", reason: "capability-not-granted" },
];

/** What a host returns for each read, as main hands it back: a new object every time. */
function hostRead(op: string, reads: number, params: Record<string, unknown> = {}): unknown {
  switch (op) {
    case "workspace.get":
      return { workspaceId: WS, branch: `zeros/${reads}`, title: null, status: "ready", repository: { repositoryId: "web", name: "web" } };
    case "workspace.list":
      return { workspaces: [hostRead("workspace.get", reads)] };
    case "git.diff":
      return { files: [{ path: "a.ts", additions: reads, deletions: 0 }], patch: "diff --git a/a.ts b/a.ts\n", truncated: false };
    case "chats.list":
      return { chats: [{ chatId: CHAT, title: "Fix", agentId: "fixture", updatedAt: 1 }] };
    case "messages.window":
      return { chatId: params.chatId, entries: WINDOW_ENTRIES, hasOlder: false };
    default:
      return {};
  }
}

const hostView = (change: Partial<RemoteHostView> = {}): RemoteHostView =>
  ({
    hostId: HOST_A, name: "studio.local", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: "SHA256:ssh", lastSeen: null,
    repositoryLabels: {}, connected: true, state: null, grant: { repositories: { web: ["read"] } }, pairing: PAIRING, ...change,
  });

function commands(change: Partial<RemoteHostCommands> = {}) {
  let reads = 0;
  const fake = {
    list: vi.fn(async () => ({ enabled: true, hosts: [hostView()] })),
    connect: vi.fn(async () => ({ ok: true })),
    disconnect: async () => ({ ok: true }),
    open: vi.fn(async (hostId: string, workspaceId: string) => ({ ok: true, result: { scope: scopeOf(hostId, workspaceId) } })),
    operations: async () => ({ ok: false, reason: "not-available" }),
    // A new object each time, as main hands back what the host just said.
    read: vi.fn(async (_hostId: string, op: string, _destination?: unknown, params: Record<string, unknown> = {}) =>
      ({ ok: true, result: hostRead(op, (reads += 1), params) })),
    operate: vi.fn(async () => ({ ok: true })),
    answer: vi.fn(async () => ({ ok: true })),
    handout: vi.fn(async () => ({ ok: true, result: "taken" })),
    pending: vi.fn(async () => ({ ok: true, result: { requests: [] } })),
    resync: vi.fn(async () => ({ ok: true })),
    uncertain: vi.fn(async () => ({ ok: true, result: { sends: [], unreadable: 0, pairing: PAIRING } })),
    checkStatus: vi.fn(async () => ({ ok: true })),
    retry: vi.fn(async () => ({ ok: true })),
    dismiss: vi.fn(async () => ({ ok: true })),
    prompts: vi.fn(async () => ({ ok: true, result: { prompts: [], failed: [] } })),
    files: vi.fn(async (): Promise<Awaited<ReturnType<RemoteHostCommands["files"]>>> => ({ ok: true, result: { here: false } })),
    history: async () => ({ ok: true }),
    ...change,
  };
  return fake;
}

function bridge<C extends RemoteHostCommands = ReturnType<typeof commands>>(
  options: { active?: () => boolean; hosts?: readonly RemoteHostView[]; enabled?: boolean; now?: number; commands?: C } = {},
) {
  const fake = (options.commands ?? commands()) as C;
  const instance = new RemoteHostBridge({ commands: fake, active: options.active ?? (() => true), now: () => options.now ?? 1_000 });
  instance.apply({ kind: "hosts", enabled: options.enabled ?? true, hosts: [...(options.hosts ?? [hostView()])] });
  return { instance, fake };
}

it("hands what main says of a file to its box, and asks a computer that is back whether it has one", async () => {
  const { instance } = bridge({ hosts: [hostView({ connected: false })] });
  const file = { attachmentId: CHAT, name: "notes.md", mimeType: "text/markdown", size: 3 }, shown: object[] = [], at = { hostId: HOST_A, workspaceId: WS, attachmentId: CHAT };
  await expect(instance.attachments.send({ hostId: HOST_A, workspaceId: WS }, file, undefined, standing => { shown.push(standing); })).rejects.toThrow("Connect to that computer first.");
  instance.apply({ kind: "file", ...at, percent: 40 });
  instance.apply({ kind: "file", ...at, hostId: HOST_B, percent: 60 });
  expect(shown).toEqual([{ percent: 40 }]);
  instance.apply({ kind: "hosts", enabled: true, hosts: [hostView()] });
  await vi.waitFor(() => expect(shown).toHaveLength(2));
  expect(shown[1]).toHaveProperty("problem");
});

it.each([1, 2])("asks before sending an archive to an older computer (revision %i)", async revision => {
  const operate = vi.fn(async () => ({ ok: true, result: { workspaceId: WS, archivedAt: 1 } }));
  const { instance } = bridge({ commands: commands({
    operations: async () => ({ ok: true, result: { operations: [{ operation: "workspace.archive", revision, state: "available" }] } }),
    operate,
  }) });
  if (revision === 1) {
    expect(await instance.archiveWorkspace(remoteKey, {})).toBeNull();
    expect(operate).not.toHaveBeenCalled();
  }
  expect(await instance.archiveWorkspace(remoteKey, {}, revision === 1)).toMatchObject({ archivedAt: 1 });
  expect(operate.mock.calls[0] as unknown[]).toContainEqual(revision === 1 ? {} : { details: true });
});

function client() {
  const request = vi.fn(async (message: Record<string, unknown>) =>
    ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { chats: [], chatDeletions: [] } }));
  const send = vi.fn();
  const peer = {
    client: { request, send, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as unknown as RuntimeClient,
    scope: { ...cloud, root: "/workspace/repo", engineWorkspaceId: "local-main" },
    release: vi.fn(),
  } as CloudPeer;
  const open = vi.fn(async () => peer);
  const localRequest = vi.spyOn(RuntimeClient.prototype, "request");
  const localConnected = vi.spyOn(RuntimeClient.prototype, "requestConnected");
  const localSend = vi.spyOn(RuntimeClient.prototype, "send");
  const nativeInvoke = vi.fn(async () => ({ direct: true }));
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke: nativeInvoke, on: () => () => {} } });
  const runtime = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  const untouched = () => {
    expect(nativeInvoke).not.toHaveBeenCalled();
    expect(localRequest).not.toHaveBeenCalled();
    expect(localConnected).not.toHaveBeenCalled();
    expect(localSend).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  };
  return { runtime, untouched, localRequest, request, open };
}

afterEach(() => {
  setRemoteRouter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("what a chat's next message runs with", () => {
  const announced = (revision: number) => async () => ({ ok: true, result: { operations: [["chats.queue", revision], ["AGENT_SET_MODE", 1], ["AGENT_SET_MODEL", 1]]
    .map(([operation, revision]) => ({ operation, revision, state: "available" })) } });
  const answers = (operation: string, params: Record<string, unknown> = {}) => operation === "chats.queue"
    ? { chatId: CHAT, paused: null, waiting: [], ...(params.includeChoice ? { choice: { modeId: null, modelId: null } } : {}) } : hostRead(operation, 1, params);
  const setup = (revision: number) => {
    const read = vi.fn(async (_host: string, operation: string, _to?: unknown, params?: Record<string, unknown>) => ({ ok: true, result: answers(operation, params) }));
    const operate = vi.fn(async (_host: string, _operation: string, _to: unknown, _params: Record<string, unknown>): Promise<Awaited<ReturnType<RemoteHostCommands["operate"]>>> => ({ ok: true }));
    const prompts = async () => ({ ok: true, result: { prompts: [], failed: [], deviceId: CHAT } });
    const { instance } = bridge({ commands: commands({ operations: announced(revision), read, operate, prompts }) });
    return { instance, operate, reads: () => read.mock.calls.filter(([, operation]) => operation === "chats.queue").map(call => call[3]) };
  };

  it("is asked for only where the host announces it", async () => {
    const before = setup(1), now = setup(2), reasons = setup(4);
    for (const { instance } of [before, now, reasons]) instance.queues.subscribe(chatKey, () => {});
    await vi.waitFor(() => expect(now.instance.queues.view(chatKey)?.choice).toEqual({ modeId: null, modelId: null }));
    await vi.waitFor(() => expect(before.reads()).toEqual([{ chatId: CHAT }]));
    expect(now.reads()).toEqual([{ chatId: CHAT, includeChoice: true }]);
    await vi.waitFor(() => expect(reasons.reads()).toEqual([{ chatId: CHAT, includeChoice: true, includeEffort: true, includeReason: true }]));
    expect(before.instance.queues.view(chatKey)?.choice).toBeUndefined();
  });

  it("is changed in that workspace, and a refusal keeps its reason", async () => {
    const { instance, operate } = setup(2);
    instance.queues.subscribe(chatKey, () => {});
    await vi.waitFor(() => expect(instance.queues.view(chatKey)?.choice).toBeDefined());
    const sent = () => operate.mock.calls.map(([host, operation, , params]) => [host, operation, params]);
    await instance.queues.choose(chatKey, { modeId: "plan" });
    await instance.queues.choose(chatKey, { modelId: null });
    expect(sent()).toEqual([[HOST_A, "AGENT_SET_MODE", { chatId: CHAT, modeId: "plan" }], [HOST_A, "AGENT_SET_MODEL", { chatId: CHAT, modelId: null }]]);
    operate.mockResolvedValueOnce({ ok: false, reason: "failed", error: { code: "agent-choice-invalid", message: "No" }, operationId: CHAT });
    await expect(instance.queues.choose(chatKey, { modeId: "default" })).rejects.toMatchObject({ reason: "agent-choice-invalid" });
  });
});

describe("a model's effort and speed", () => {
  const model = { id: "opus", name: "Opus 5.6", efforts: ["low", "high"] }, now = { ...model, speeds: ["fast"] };
  const row = (models: object[]) => ({ provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [], models });
  // Word for word what a computer took before it knew either, and what it takes since.
  const chat = z.uuid(), id = z.string().max(128).nullable(), yes = z.literal(true).optional();
  const ages = {
    before: { revisions: { "agents.list": 1, "chats.queue": 2, AGENT_SET_MODEL: 1 },
      "agents.list": z.strictObject({ refresh: z.boolean().optional(), models: z.boolean().optional() }), "chats.queue": z.strictObject({ chatId: chat, includeChoice: yes }),
      AGENT_SET_MODEL: z.strictObject({ chatId: chat, modelId: id }) },
    now: { revisions: { "agents.list": 2, "chats.queue": 3, AGENT_SET_MODEL: 2 },
      "agents.list": z.strictObject({ refresh: z.boolean().optional(), models: z.boolean().optional(), speeds: yes }), "chats.queue": z.strictObject({ chatId: chat, includeChoice: yes, includeEffort: yes }),
      AGENT_SET_MODEL: z.strictObject({ chatId: chat, modelId: id, effort: id.optional(), speed: z.enum(["off", "fast", "ultrafast"]).optional() }) },
  };
  it.each([[2, undefined], [3, true]])("asks which programs a computer still brings only where it can say so: revision %i", async (revision, coming) => {
    const read = vi.fn(async (_host: string, operation: string, _to?: unknown, params?: Record<string, unknown>) => ({ ok: true, result: operation === "agents.list" ? { checkedAt: 1, agents: [row([])] } : hostRead(operation, 1, params) }));
    const { instance } = bridge({ hosts: [hostView({ grant: { repositories: { web: ["read", "run-agent"] } } })], commands: commands({
      operations: async () => ({ ok: true, result: { operations: [{ operation: "agents.list", revision, state: "available" }] } }), read }) });
    instance.agentLists.subscribe(HOST_A, () => {});
    await vi.waitFor(() => expect(instance.agentLists.view(HOST_A)).toBeDefined());
    expect(read.mock.calls.find(([, operation]) => operation === "agents.list")![3]).toEqual({ models: true, speeds: true, ...(coming && { coming }) });
  });
  it.each([
    ["a person's own computer", null, 2, "available", { web: "acme/web" }], ["one that can't go on with a branch yet", null, 1, "available", {}],
    ["one that doesn't say", null, 2, "unavailable", {}], ["an organization's", "org", 2, "available", {}],
  ] as const)("asks for the repositories on GitHub only where a workspace can go on with a branch: %s", async (_which, organizationId, revision, state, expected) => {
    const read = vi.fn(async () => ({ ok: true, result: { repositories: [{ repositoryId: "web", project: "acme/web" }] } }));
    const { instance } = bridge({ hosts: [hostView({ organizationId })], commands: commands({ read, operations: async () => ({ ok: true, result: { operations: [
      { operation: "workspace.create", revision, state: "available" }, { operation: "hostGithub.projects", revision: 1, state, ...(state === "unavailable" && { reason: "not-on-this-placement" }) },
    ] } }) }) });
    expect(await instance.githubProjects(HOST_A)).toEqual(expected);
    expect(read.mock.calls).toEqual("web" in expected ? [[HOST_A, "hostGithub.projects", { kind: "host", hostId: HOST_A }, {}]] : []);
  });
  it.each(["before", "now"] as const)("goes only to a computer that takes them: %s", async age => {
    const { revisions, ...takes } = ages[age], refused = vi.fn();
    const ask = (operation: string, params: unknown) => {
      const checked = takes[operation as keyof typeof takes]?.safeParse(params);
      if (checked && !checked.success) refused(operation, params);
      return !checked || checked.success;
    };
    const read = vi.fn(async (_host: string, operation: string, _to?: unknown, params: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: unknown; reason?: string }> => {
      if (!ask(operation, params)) return { ok: false, reason: "invalid-params" };
      if (operation === "agents.list") return { ok: true, result: { checkedAt: 1, agents: [row([params.speeds ? now : model])] } };
      return { ok: true, result: operation === "chats.queue"
        ? { chatId: CHAT, paused: null, waiting: [], choice: { modeId: null, modelId: "opus", ...(params.includeEffort ? { effort: "high", speed: "fast" } : {}) } } : hostRead(operation, 1, params) };
    });
    const operate = vi.fn(async (_host: string, operation: string, _to: unknown, params: Record<string, unknown>) => ask(operation, params) ? { ok: true } : { ok: false, reason: "invalid-params" });
    const { instance } = bridge({ hosts: [hostView({ grant: { repositories: { web: ["read", "run-agent"] } } })], commands: commands({
      operations: async () => ({ ok: true, result: { operations: Object.entries(revisions).map(([operation, revision]) => ({ operation, revision, state: "available" })) } }), read, operate: operate as never,
      prompts: async () => ({ ok: true, result: { prompts: [], failed: [], deviceId: CHAT } }),
    }) });
    instance.agentLists.subscribe(HOST_A, () => {});
    instance.queues.subscribe(chatKey, () => {});
    await vi.waitFor(() => expect([instance.agentLists.view(HOST_A), instance.queues.view(chatKey)?.choice]).not.toContain(undefined));
    // An earlier computer names efforts, but a chat there can't have one: the menu is told of none.
    const [claude] = instance.agentLists.view(HOST_A)!.agents, choice = instance.queues.view(chatKey)!.choice!;
    expect(claude!.models).toEqual([age === "now" ? now : { id: "opus", name: "Opus 5.6" }]);
    expect(choice).toEqual({ modeId: null, modelId: "opus", ...(age === "now" && { effort: "high", speed: "fast" }) });
    await instance.queues.choose(chatKey, pickedModel(claude!, "opus"));
    await instance.queues.choose(chatKey, pickedModel(claude!, null));
    expect(operate.mock.calls.map(([, , , params]) => params)).toEqual([{ chatId: CHAT, modelId: "opus", ...(age === "now" && { effort: "high", speed: "off" }) }, { chatId: CHAT, modelId: null }]);
    expect(sentChoice(claude!, { modeId: null, modelId: "opus" })).toEqual({ modeId: null, modelId: "opus", ...(age === "now" && { effort: null, speed: "off" }) });
    expect(refused).not.toHaveBeenCalled();
  });
});

it("names what Stop overtook only to a computer that reads it", async () => {
  const stopped = async (revision: number) => {
    const operate = vi.fn(async (_host: string, _operation: string, _to: unknown, _params: Record<string, unknown>) => ({ ok: true, result: { cancelled: true } }));
    const { instance } = bridge({ commands: commands({
      operations: async () => ({ ok: true, result: { operations: [{ operation: "AGENT_CANCEL", revision, state: "available" }] } }), operate,
      prompts: async () => ({ ok: true, result: { prompts: [{ operationId: WS2, text: "late", state: "unsent" }], failed: [], deviceId: CHAT } }),
    }) });
    instance.queues.subscribe(chatKey, () => {});
    await vi.waitFor(() => expect(instance.queues.view(chatKey)).toBeDefined());
    instance.queues.event(chatKey, { kind: "message", state: "running", turnId: "turn-1" });
    await instance.queues.stop(chatKey);
    return operate.mock.calls.map(([, operation, , params]) => [operation, params]);
  };
  expect(await stopped(1)).toEqual([["AGENT_CANCEL", { chatId: CHAT, turnId: "turn-1" }]]);
  expect(await stopped(2)).toEqual([["AGENT_CANCEL", { chatId: CHAT, turnId: "turn-1", before: [WS2] }]]);
});

describe("a workspace whose access changed on a connected computer", () => {
  const chat = (n: number) => `4444444${n}-4444-4444-8444-444444444444`;
  const workspace = (workspaceId: string, n: number) => ({
    ...hostRead("workspace.get", 1) as object, workspaceId, chats: [{ chatId: chat(n), title: null, agentId: null, updatedAt: 1 }],
  });
  const snapshot = () => ({
    order: { bootId: CHAT, sequence: 1 }, workspaces: [workspace(WS, 1), workspace(WS2, 2)], requests: [], transcriptsTruncated: false, workspacesTruncated: false,
    transcripts: [[WS, 1], [WS2, 2]].map(([workspaceId, n]) => ({ workspaceId, chatId: chat(n as number), entries: WINDOW_ENTRIES, hasOlder: false })),
  });
  const prompt = (workspaceId: string, n: number) => ({
    workspaceId, chatId: chat(n), turnId: CHAT, kind: "permission", requestId: `6666666${n}-6666-4666-8666-666666666666`, resolverEpoch: 1, expiresAt: 9_999, title: "Run",
  });
  function shown() {
    const answers: (() => void)[] = [];
    const held = commands();
    const { instance } = bridge({ commands: { ...held, read: vi.fn(async (host: string, operation: string, _to?: unknown, params?: Record<string, unknown>) => {
      if (operation === "git.diff") await new Promise<void>(resolve => { answers.push(resolve); });
      return { ok: true, result: hostRead(operation, 1, params) };
    }) } });
    instance.apply({ kind: "sync", hostId: HOST_A, stream: CHAT, seq: 0, mode: "resynced", snapshot: snapshot(), requests: [prompt(WS, 1), prompt(WS2, 2)] });
    return { instance, answers };
  }
  const key2 = remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS2 });

  it.each(["removed", "changed"] as const)("drops what it held of that one and every late answer, and nothing of another (%s)", async how => {
    const { instance, answers } = shown();
    const late = instance.diff(remoteKey), other = instance.diff(key2);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    instance.apply({ kind: "access", hostId: HOST_A, changed: [], removed: [], [how]: [WS] });
    for (const answer of answers) answer();
    await expect(late).rejects.toMatchObject({ reason: "host-changed" });
    expect((await other).key).toBe(key2);
    const content = instance.content(HOST_A)!;
    expect(Object.keys(content.transcripts)).toEqual([chat(2)]);
    expect(Object.keys(content.workspaces).sort()).toEqual(how === "removed" ? [WS2] : [WS, WS2]);
    expect(Object.values(content.prompts).map(ask => ask.workspaceId).sort()).toEqual(how === "removed" ? [WS2] : [WS, WS2]);
    // The stream goes on, and what is still seen can be read again.
    const again = instance.diff(remoteKey);
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]!();
    expect((await again).key).toBe(remoteKey);
  });

  it("only lists again one named under the access it had, and one it never saw", async () => {
    const { instance, answers } = shown(), frames: unknown[] = [];
    onTestFinished(instance.rows.subscribe(() => {}));
    await vi.waitFor(() => expect(instance.rows.view()).not.toEqual([]));
    const late = instance.diff(remoteKey), refresh = vi.spyOn(instance.rows, "refresh"), before = instance.content(HOST_A)!;
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    onTestFinished(onRemoteRouterChange(frame => { if (frame) frames.push(frame); }));
    instance.apply({ kind: "access", hostId: HOST_A, changed: ["99999999-9999-4999-8999-999999999999"], removed: [], listed: [WS] });
    expect(refresh).toHaveBeenCalledWith(HOST_A);
    answers[0]!();
    expect((await late).key).toBe(remoteKey);
    const { transcripts, workspaces, prompts } = instance.content(HOST_A)!;
    expect({ transcripts, workspaces, prompts }).toEqual({ transcripts: before.transcripts, workspaces: before.workspaces, prompts: before.prompts });
    expect(frames).toEqual([{ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [remoteKey] }]);
  });
});

it("shows a computer's rows under its organization once that is known", async () => {
  const { instance } = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: hostRead("workspace.list", 1) })) }) }), seen = vi.fn();
  onTestFinished(instance.rows.subscribe(seen));
  await vi.waitFor(() => expect(instance.rows.view()).toMatchObject([{ organizationId: undefined }]));
  seen.mockClear();
  instance.apply({ kind: "hosts", enabled: true, hosts: [{ ...hostView(), organizationId: "org_1" }] });
  expect(instance.rows.view()).toMatchObject([{ organizationId: "org_1" }]);
  expect(seen).toHaveBeenCalled();
});

describe("a chat kept on this device", () => {
  const read = { type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: chatKey, limit: 200 } };
  const saved = { method: "history", messages: [{ id: "0", role: "user", text: "asked" }, { id: "1", role: "agent", text: "answered" }], before: null, shown: [{ msgId: "m1", createdAt: 5 }, { msgId: "m2", createdAt: 6 }] };
  const kept = (hosts?: RemoteHostView[]) => {
    const history = vi.fn(async (_action: RemoteHistoryAction): Promise<Awaited<ReturnType<RemoteHostCommands["history"]>>> => ({ ok: true }));
    return { history, instance: bridge({ hosts, commands: commands({ history }) }).instance, saves: () => history.mock.calls.map(([action]) => action).filter(action => action.do === "save") };
  };

  it("is saved after a read, under the access it was read with, and only while the computer allows it", async () => {
    const off = kept();
    await off.instance.request(read);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(off.history).not.toHaveBeenCalled();
    expect(await off.instance.savedMessages(chatKey)).toBeNull();
    const on = kept([hostView({ savesHistory: true })]);
    await on.instance.request(read);
    await vi.waitFor(() => expect(on.saves()).toHaveLength(1));
    expect(on.saves()[0]).toEqual({
      do: "save", hostId: HOST_A, workspaceId: WS, chatId: CHAT, accessRevision: "grant-1", bindingGeneration: 1,
      page: { method: "history", messages: [{ id: "0", role: "user", text: "fix it" }], shown: [{ msgId: expect.stringMatching(/:1$/), createdAt: 1 }], before: null },
      names: { workspace: expect.objectContaining({ repository: expect.objectContaining({ repositoryId: expect.any(String) }) }), chat: expect.objectContaining({ updatedAt: expect.any(Number) }), github: null },
    });
  });

  it("starts with what is open when the person turns it on", async () => {
    const { instance } = kept(), frames: unknown[] = [];
    await instance.request(read);
    onTestFinished(onRemoteRouterChange(frame => { if (frame) frames.push(frame); }));
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ savesHistory: true })] });
    expect(frames).toEqual([expect.objectContaining({ type: "DB_CHANGED", workspaceId: remoteKey, kinds: expect.arrayContaining(["messages"]) })]);
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ savesHistory: true })] });
    expect(frames).toHaveLength(1);
  });

  it("is hidden with everything else of a computer past its limit, and comes back with what was typed", async () => {
    const { instance, history } = kept([hostView({ connected: false, savesHistory: true })]);
    history.mockResolvedValue({ ok: true, result: saved });
    const late = instance.savedMessages(chatKey);
    instance.queues.drafts.set(chatKey, "half a sentence");
    const report = (change: Partial<RemoteHostView>) => instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ savesHistory: true, ...change })] });
    report({ connected: false, expired: true });
    await expect(late).rejects.toMatchObject({ reason: "host-changed" });
    expect(await instance.savedMessages(chatKey)).toBeNull();
    report({ connected: true, expired: true });
    expect(instance.connected(chatKey)).toBe(false);
    await expect(instance.request(read)).rejects.toThrow();
    report({ connected: true });
    expect(instance.connected(chatKey)).toBe(true);
    await expect(instance.request(read)).resolves.toMatchObject({ op: "messages.window" });
    expect(instance.queues.drafts.get(chatKey)).toEqual({ text: "half a sentence" });
  });

  it("opens without a connection, and not once access moved while it was being read", async () => {
    const { instance, history } = kept([hostView({ connected: false, savesHistory: true })]);
    history.mockResolvedValue({ ok: true, result: saved });
    expect(await instance.savedMessages(chatKey)).toEqual([
      { id: "m1", kind: "text", role: "user", text: "asked", createdAt: 5 }, { id: "m2", kind: "text", role: "agent", text: "answered", createdAt: 6 },
    ]);
    await expect(instance.request(read)).rejects.toThrow();
    const late = instance.savedMessages(chatKey);
    instance.apply({ kind: "access", hostId: HOST_A, changed: [], removed: [WS] });
    await expect(late).rejects.toMatchObject({ reason: "host-changed" });
    history.mockResolvedValue({ ok: true, result: { ...saved, messages: "nonsense" } });
    expect(await instance.savedMessages(chatKey)).toBeNull();
    history.mockResolvedValue({ ok: false });
    expect(await instance.savedMessages(chatKey)).toBeNull();
  });
});

describe("the one remote workspace a request names", () => {
  it("is the same in every identity, or the request is refused", () => {
    expect(remoteRequestTarget(getWorkspace)).toMatchObject({ hostId: HOST_A, workspaceId: WS });
    const chat = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, "chat-1");
    expect(remoteRequestTarget({ params: { workspaceId: remoteKey, chatId: chat } })).toMatchObject({ hostId: HOST_A, workspaceId: WS });
    for (const params of [
      { workspaceId: remoteKey, chatId: cloudScopedId(cloud, "chat-1") },
      { workspaceId: remoteKey, cwd: "/Users/me/web" },
      { workspaceId: remoteKey, chatId: remoteScopedId({ hostId: HOST_B, workspaceId: WS }, "chat-1") },
      { workspaceId: remoteKey, chatId: remoteScopedId({ hostId: HOST_A, workspaceId: WS2 }, "chat-1") },
      { workspaceId: "remote://not-a-host" },
      { workspaceId: "/Users/me/web" },
    ]) expect(() => remoteRequestTarget({ type: "WORKSPACE_REQUEST", op: "workspace.get", params })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
  });
});

describe("a typed remote call dispatches only for a paired, connected and granted host with the gate on", () => {
  it.each([
    ["the gate is inactive", { active: () => false }],
    ["main reports the feature off", { enabled: false }],
    ["the host is not paired", { hosts: [] }],
    ["the host is not connected", { hosts: [hostView({ connected: false, state: "unreachable" })] }],
    ["the grant expired", { hosts: [hostView({ grant: { repositories: { web: ["read"] }, expiresAt: 1_000 } })] }],
    ["nothing is granted", { hosts: [hostView({ grant: { repositories: { web: [] } } })] }],
    ["another host is the one connected", { hosts: [hostView({ hostId: HOST_B })] }],
  ] as const)("refuses when %s, and asks main nothing", async (_case, options) => {
    const { instance, fake } = bridge(options);
    await expect(instance.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.messages(chatKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.pending(HOST_A)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.operate({ kind: "repository", hostId: HOST_A, repositoryId: "web" }, "workspace.create"))
      .rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    for (const call of [fake.read, fake.operate, fake.answer, fake.pending, fake.connect]) expect(call).not.toHaveBeenCalled();
  });

  it("refuses generic requests no host answers, without asking one", async () => {
    const { instance, fake } = bridge();
    for (const message of [
      { type: "WORKSPACE_REQUEST", op: "workspace.archive", params: { workspaceId: remoteKey } },
      { type: "WORKSPACE_REQUEST", op: "files.read", params: { cwd: remoteKey, path: "a.ts" } },
      { type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: remoteKey, limit: 5 } },
      { type: "WORKSPACE_REQUEST", op: "constructor", params: { workspaceId: remoteKey } },
      { type: "AGENT_PROMPT", sessionId: remoteKey },
      { type: "WORKSPACE_REQUEST", op: "git.diff", params: { workspaceId: remoteKey } },
      { type: "WORKSPACE_REQUEST", op: "messages.window", params: { workspaceId: remoteKey, chatId: chatKey } },
    ]) await expect(instance.request(message)).rejects.toMatchObject({ code: "REMOTE_UNSUPPORTED" });
    await expect(instance.request({ type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: `${remoteKey}/src` } }))
      .rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(fake.read).not.toHaveBeenCalled();
  });

  it("refuses an answer on another host than the one asked, and a malformed or partial remote identity", async () => {
    const { instance, fake } = bridge();
    await expect(instance.answer(HOST_A, { destination: { hostId: HOST_B } }, {})).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    for (const key of [`${remoteKey}/src`, "remote://not-a-host", "/Users/me/web", cloudWorkspaceKey(cloud)])
      await expect(instance.workspace(key)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.messages(remoteScopedId({ hostId: HOST_A, workspaceId: WS }, "not-a-chat"))).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await expect(instance.messages(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(fake.read).not.toHaveBeenCalled();
    expect(fake.answer).not.toHaveBeenCalled();
  });
});

describe("typed remote reads", () => {
  it("return remote result types under qualified identities, read from the host every time", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    try {
      const first = await instance.workspace(remoteKey);
      const second = await instance.workspace(remoteKey.toUpperCase().replace("REMOTE://", "remote://"));
      expect(first).toEqual({
        key: remoteKey, hostId: HOST_A, workspaceId: WS, branch: "zeros/1", title: null, status: "ready", repository: { repositoryId: "web", name: "web" },
      });
      expect(second.branch).toBe("zeros/2");
      // No native path anywhere in a remote result.
      expect(Object.keys(first)).not.toEqual(expect.arrayContaining(["path", "repoRoot", "id"]));
      expect(await instance.workspaces(HOST_A)).toEqual([expect.objectContaining({ key: remoteKey, branch: "zeros/3" })]);
      expect(await instance.diff(remoteKey)).toEqual({
        key: remoteKey, files: [{ path: "a.ts", additions: 4, deletions: 0 }], patch: "diff --git a/a.ts b/a.ts\n", truncated: false,
      });
      expect(await instance.chats(remoteKey)).toEqual([{ key: chatKey, chatId: CHAT, title: "Fix", agentId: "fixture", updatedAt: 1 }]);
      expect(await instance.messages(chatKey, { limit: 50 })).toEqual({
        key: chatKey, entries: WINDOW_ENTRIES, hasOlder: false,
      });
      expect(vi.mocked(fake.read).mock.calls).toEqual([
        [HOST_A, "workspace.get", destination, {}],
        [HOST_A, "workspace.get", destination, {}],
        [HOST_A, "workspace.list", undefined, {}],
        [HOST_A, "git.diff", destination, {}],
        [HOST_A, "chats.list", destination, {}],
        [HOST_A, "messages.window", destination, { chatId: CHAT, limit: 50 }],
      ]);
      expect(activeRemoteHostBridge()).toBe(instance);
      untouched();
    } finally { runtime.dispose(); }
  });

  it("resolves search hits within the requested host and refuses malformed or mismatched replies", async () => {
    const result = { workspaceId: WS, bindingGeneration: 2, incomplete: false, truncated: false,
      hits: [{ chatId: CHAT, seq: 5, recordedAt: 10, text: "fix it" }] };
    const read = vi.fn(async () => ({ ok: true, result }));
    const { instance } = bridge({ commands: commands({ read }) });
    expect(await instance.searchMessages(remoteKey, "fix", 1)).toEqual({
      key: remoteKey, bindingGeneration: 2, incomplete: false, truncated: false,
      hits: [{ key: chatKey, seq: 5, recordedAt: 10, text: "fix it" }],
    });
    expect(read).toHaveBeenCalledWith(HOST_A, "messages.search", destination, { query: "fix", limit: 1 });
    await expect(instance.searchMessages(remoteKey, " ")).rejects.toMatchObject({ reason: "invalid-params" });
    await expect(instance.searchMessages("remote:broken", "fix")).rejects.toBeDefined();
    expect(read).toHaveBeenCalledTimes(1);
    for (const bad of [{ ...result, workspaceId: WS2 }, { ...result, hits: [...result.hits, ...result.hits] },
      { ...result, hits: [{ ...result.hits[0]!, chatId: chatKey }] }]) {
      read.mockResolvedValueOnce({ ok: true, result: bad });
      await expect(instance.searchMessages(remoteKey, "fix", 1)).rejects.toMatchObject({ reason: "invalid-response" });
    }
  });

  it.each(["search", "messages", "workspace", "pending"])("refuses %s if a new pairing wins the race with reply delivery", async method => {
    let resolveRead!: (value: { ok: boolean; result: unknown }) => void;
    let resolveList!: (value: { enabled: boolean; hosts: RemoteHostView[] }) => void;
    const response = new Promise<{ ok: boolean; result: unknown }>(resolve => { resolveRead = resolve; });
    const listing = new Promise<{ enabled: boolean; hosts: RemoteHostView[] }>(resolve => { resolveList = resolve; });
    const { instance } = bridge({ commands: commands({ read: () => response, pending: () => response, list: () => listing }) });
    const reading = method === "search" ? instance.searchMessages(remoteKey, "old")
      : method === "messages" ? instance.messages(chatKey)
      : method === "workspace" ? instance.workspace(remoteKey) : instance.pending(HOST_A);
    const refreshed = instance.refresh();
    const result = method === "search" ? {
      workspaceId: WS, bindingGeneration: 1, incomplete: false, truncated: false,
      hits: [{ chatId: CHAT, seq: 5, recordedAt: 10, text: "old pairing" }],
    } : method === "messages" ? hostRead("messages.window", 1, { chatId: CHAT })
      : method === "workspace" ? hostRead("workspace.get", 1) : { requests: [] };
    resolveRead({ ok: true, result });
    resolveList({ enabled: true, hosts: [hostView({ pairing: "b".repeat(32) })] });
    await refreshed;
    await expect(reading).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "host-changed" });
  });

  it("keeps only the operation outcome if a new pairing wins the race with reply delivery", async () => {
    const response = { ok: false, reason: "uncertain", operationId: WS2, result: { detail: "old pairing" } };
    let reply!: () => void;
    const operate = vi.fn(() => new Promise<typeof response>(resolve => { reply = () => resolve(response); }));
    const { instance } = bridge({ commands: commands({
      operate,
      list: async () => {
        reply();
        return { enabled: true, hosts: [hostView({ pairing: "b".repeat(32) })] };
      },
    }) });
    const writing = instance.operate(destination, "AGENT_CANCEL", {});
    await vi.waitFor(() => expect(operate).toHaveBeenCalledOnce());
    await instance.refresh();
    expect(await writing).toEqual({ ok: false, reason: "uncertain", operationId: WS2 });
  });

  it("sends no change to a host whose access changed before it could leave", async () => {
    const operate = vi.fn(async () => ({ ok: true }));
    const { instance } = bridge({ commands: commands({ operate }) });
    const writing = instance.operate(destination, "AGENT_CANCEL", {});
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ pairing: "b".repeat(32) })] });
    expect(await writing).toEqual({ ok: false, reason: "host-changed" });
    expect(operate).not.toHaveBeenCalled();
  });

  it("hand back the host's refusal, and a reply in another shape or for another workspace, as a remote refusal", async () => {
    const refusing = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: false, reason: "capability-not-granted" })) }) });
    await expect(refusing.instance.diff(remoteKey)).rejects.toBeInstanceOf(RemoteRefusedError);
    await expect(refusing.instance.diff(remoteKey)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "capability-not-granted" });
    const local = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: { id: WS, repoRoot: "/Users/me/web", path: "/Users/me/web" } })) }) });
    await expect(local.instance.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "invalid-response" });
    const other = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: { ...hostRead("workspace.get", 1) as object, workspaceId: WS2 } })) }) });
    await expect(other.instance.workspace(remoteKey)).rejects.toMatchObject({ reason: "invalid-response" });
    const hunks = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: { hunks: [] } })) }) });
    await expect(hunks.instance.diff(remoteKey)).rejects.toMatchObject({ reason: "invalid-response" });
  });

  it("drop a read, operation, answer or pending reply that lands after the gate went off, main turned it off or the bridge closed", async () => {
    type Reply = { ok: boolean; result?: unknown };
    for (const invalidate of ["inactive", "main-off", "closed"] as const) {
      let active = true;
      const releases: Array<(value: Reply) => void> = [];
      const held = () => new Promise<Reply>(resolve => { releases.push(resolve); });
      const { instance } = bridge({
        active: () => active,
        commands: commands({ read: vi.fn(held), operate: vi.fn(held), answer: vi.fn(held), pending: vi.fn(held) }),
      });
      const calls = [
        instance.workspace(remoteKey),
        instance.messages(chatKey),
        instance.operate(destination, "AGENT_CANCEL", {}),
        instance.answer(HOST_A, { destination: { hostId: HOST_A } }, {}),
        instance.pending(HOST_A),
      ];
      await vi.waitFor(() => expect(releases).toHaveLength(5));
      if (invalidate === "inactive") active = false;
      else if (invalidate === "main-off") instance.apply({ kind: "hosts", enabled: false, hosts: [] });
      else instance.close();
      // Even if main turns it back on before the replies land.
      if (invalidate === "main-off") instance.apply({ kind: "hosts", enabled: true, hosts: [hostView()] });
      for (const release of releases) release({ ok: true, result: hostRead("workspace.get", 1) });
      for (const call of calls) await expect(call).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    }
  });

  it("drop a host list asked for before main turned the feature off", async () => {
    let release: (value: { enabled: boolean; hosts: RemoteHostView[] }) => void = () => {};
    const { instance } = bridge({ commands: commands({ list: vi.fn(() => new Promise<{ enabled: boolean; hosts: RemoteHostView[] }>(resolve => { release = resolve; })) }) });
    const refreshed = instance.refresh();
    instance.apply({ kind: "hosts", enabled: false, hosts: [] });
    release({ enabled: true, hosts: [hostView()] });
    await refreshed;
    expect(instance.host(HOST_A)).toBeUndefined();
    await expect(instance.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("drop a read or pending reply once main reported its host disconnected, regranted or gone, and still hand back an operation's outcome", async () => {
    type Reply = { ok: boolean; result?: unknown };
    const reports: Array<RemoteHostView[]> = [
      [hostView({ connected: false, state: "unreachable" })],
      [],
      [hostView({ grant: { repositories: { web: ["read", "write"] } } })],
      [hostView({ grant: { repositories: { web: ["read"] }, expiresAt: 5_000 } })],
    ];
    for (const hosts of reports) {
      const releases: Array<(value: Reply) => void> = [];
      const held = () => new Promise<Reply>(resolve => { releases.push(resolve); });
      const { instance } = bridge({ commands: commands({ read: vi.fn(held), operate: vi.fn(held), answer: vi.fn(held), pending: vi.fn(held) }) });
      const read = instance.workspace(remoteKey);
      const pending = instance.pending(HOST_A);
      const operated = instance.operate(destination, "AGENT_CANCEL", {});
      const answered = instance.answer(HOST_A, { destination: { hostId: HOST_A } }, {});
      await vi.waitFor(() => expect(releases).toHaveLength(4));
      instance.apply({ kind: "hosts", enabled: true, hosts });
      // Even when the host is back as it was before the reply lands.
      instance.apply({ kind: "hosts", enabled: true, hosts: [hostView()] });
      for (const release of releases) release({ ok: true, result: hostRead("workspace.get", 1) });
      await expect(read).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "host-changed" });
      await expect(pending).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "host-changed" });
      // Only the outcome: the content the host returned with it (here, a workspace to open) is dropped.
      expect(await operated).toEqual({ ok: true });
      expect(await answered).toEqual({ ok: true });
    }
  });

  it("hand back an unchanged host's operation result in full, and an uncertain one's id once its host changed", async () => {
    const created = { ok: true, result: { workspaceId: WS }, operationId: CHAT };
    const { instance } = bridge({ commands: commands({ operate: vi.fn(async () => created) }) });
    expect(await instance.operate({ kind: "repository", hostId: HOST_A, repositoryId: "web" }, "workspace.create", {})).toEqual(created);
    type Reply = { ok: boolean; reason?: string; operationId?: string; result?: unknown };
    let release: (value: Reply) => void = () => {};
    const operate = vi.fn(() => new Promise<Reply>(resolve => { release = resolve; }));
    const held = bridge({ commands: commands({ operate }) });
    const operated = held.instance.operate(destination, "AGENT_CANCEL", {});
    await vi.waitFor(() => expect(operate).toHaveBeenCalledOnce());
    held.instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ connected: false, state: "unreachable" })] });
    release({ ok: false, reason: "uncertain", operationId: CHAT, result: { detail: "host text" } });
    expect(await operated).toEqual({ ok: false, reason: "uncertain", operationId: CHAT });
  });

  it.each([true, false])("say that a refused operation never started, host still connected: %s", async stays => {
    const refused = { ok: false, started: false as const, reason: "capability-not-granted", operationId: CHAT };
    let release: (value: typeof refused) => void = () => {};
    const operate = vi.fn(() => new Promise<typeof refused>(resolve => { release = resolve; }));
    const held = bridge({ commands: commands({ operate }) });
    const operated = held.instance.operate(destination, "AGENT_CANCEL", {});
    await vi.waitFor(() => expect(operate).toHaveBeenCalledOnce());
    if (!stays) held.instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ connected: false, state: "unreachable" })] });
    release(refused);
    expect(await operated).toEqual(refused);
  });

  it("refuse a read or pending reply whose grant lapsed while it was out, with no newer host report", async () => {
    let now = 1_000;
    const releases: Array<(value: { ok: boolean; result?: unknown }) => void> = [];
    const held = () => new Promise<{ ok: boolean; result?: unknown }>(resolve => { releases.push(resolve); });
    const instance = new RemoteHostBridge({
      commands: commands({ read: vi.fn(held), pending: vi.fn(held) }), active: () => true, now: () => now,
    });
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ grant: { repositories: { web: ["read"] }, expiresAt: 5_000 } })] });
    const read = instance.workspace(remoteKey);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const pending = instance.pending(HOST_A);
    now = 6_000;
    releases[0]!({ ok: true, result: hostRead("workspace.get", 1) });
    releases[1]!({ ok: true, result: { requests: [] } });
    await expect(read).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "expired" });
    await expect(pending).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "expired" });
  });

  it("hand back only the outcome of a change whose grant lapsed while it was out, with no newer host report", async () => {
    let now = 1_000;
    type Reply = { ok: boolean; reason?: string; operationId?: string; result?: unknown };
    const releases: Array<(value: Reply) => void> = [];
    const held = () => new Promise<Reply>(resolve => { releases.push(resolve); });
    const instance = new RemoteHostBridge({
      commands: commands({ operate: vi.fn(held), answer: vi.fn(held) }), active: () => true, now: () => now,
    });
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ grant: { repositories: { web: ["read", "write"] }, expiresAt: 5_000 } })] });
    const created = instance.operate({ kind: "repository", hostId: HOST_A, repositoryId: "web" }, "workspace.create", {});
    const uncertain = instance.operate(destination, "AGENT_CANCEL", {});
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    now = 6_000;
    releases[0]!({ ok: true, result: { workspaceId: WS }, operationId: CHAT });
    releases[1]!({ ok: false, reason: "uncertain", operationId: CHAT, result: { detail: "host text" } });
    // A confirmed success stays a success and an uncertain one keeps its id; nothing to open comes with either.
    expect(await created).toEqual({ ok: true, operationId: CHAT });
    expect(await uncertain).toEqual({ ok: false, reason: "uncertain", operationId: CHAT });
  });

  it("read a diff with binary files, whose line counts the host leaves null, beside text files", async () => {
    const diff = {
      files: [{ path: "logo.png", additions: null, deletions: null }, { path: "a.ts", additions: 2, deletions: 1 }],
      patch: "diff --git a/a.ts b/a.ts\n", truncated: false,
    };
    const { instance } = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: diff })) }) });
    expect(await instance.diff(remoteKey)).toEqual({ key: remoteKey, ...diff });
    // Only null stands for "not counted": a missing or negative count is still another shape.
    const malformed = bridge({ commands: commands({ read: vi.fn(async () => ({ ok: true, result: { ...diff, files: [{ path: "logo.png", additions: -1, deletions: null }] } })) }) });
    await expect(malformed.instance.diff(remoteKey)).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "invalid-response" });
  });

  it("only accepts the requested page of stashes on the selected host", async () => {
    const entry = { index: 1, ref: "stash@{1}", sha: "a".repeat(40), message: "Saved", date: 123000 };
    const result = { stashes: [entry], truncated: false };
    const read = vi.fn(async () => ({ ok: true, result }));
    const { instance } = bridge({ commands: commands({ read }) });
    const page = { offset: 1, limit: 1 };
    await expect(instance.checkout(remoteKey, "git.stashList", page)).resolves.toEqual(result);
    expect(read).toHaveBeenCalledWith(HOST_A, "git.stashList", { kind: "workspace", hostId: HOST_A, workspaceId: WS }, page);
    await expect(instance.checkout(remoteKey, "git.stashList", { limit: 201 })).rejects.toMatchObject({ reason: "invalid-params" });
    expect(read).toHaveBeenCalledOnce();
    await expect(instance.checkout(remoteKey, "git.stashList", {})).rejects.toMatchObject({ reason: "invalid-response" });
    for (const extra of [{ ref: "stash@{0}" }, { sha: "HEAD" }, { path: "secret" }]) {
      read.mockResolvedValueOnce({ ok: true, result: { ...result, stashes: [{ ...entry, ...extra }] } });
      await expect(instance.checkout(remoteKey, "git.stashList", page)).rejects.toMatchObject({ reason: "invalid-response" });
    }
  });

  it("validates checkout and terminal reads under one qualified workspace without generic dispatch", async () => {
    const read = vi.fn(async () => ({ ok: true, result: {} as unknown }));
    const { instance } = bridge({ commands: commands({ read }) });
    read.mockResolvedValueOnce({ ok: true, result: { names: ["main"], truncated: false } });
    expect(await instance.checkout(remoteKey, "git.branches", {})).toEqual({ names: ["main"], truncated: false });
    expect(read).toHaveBeenCalledWith(HOST_A, "git.branches", { kind: "workspace", hostId: HOST_A, workspaceId: WS }, {});
    await expect(instance.checkout(remoteKey, "checkout.read", { path: "../escape" })).rejects.toMatchObject({ reason: "invalid-params" });
    await expect(instance.checkout("cloud://org/ws", "git.status", {})).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ ok: true, result: { path: "other.txt", text: "x", digest: "0".repeat(64) } });
    await expect(instance.checkout(remoteKey, "checkout.read", { path: "requested.txt" })).rejects.toMatchObject({ reason: "invalid-response" });
    read.mockResolvedValueOnce({ ok: true, result: { terminals: [] } });
    expect(await instance.terminal(remoteKey, {})).toEqual({ terminals: [] });
    read.mockResolvedValueOnce({ ok: true, result: { terminalId: WS, output: "private", next: 2, gap: false } });
    await expect(instance.terminal(remoteKey, { terminalId: CHAT })).rejects.toMatchObject({ reason: "invalid-response" });
  });

  it("drops an old read when the same host is paired again with identical grants", async () => {
    let release!: (value: { ok: boolean; result: unknown }) => void;
    const waiting = new Promise<{ ok: boolean; result: unknown }>(resolve => { release = resolve; });
    const { instance } = bridge({ commands: commands({ read: vi.fn(() => waiting) }) });
    const read = instance.workspace(remoteKey);
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ pairing: "f".repeat(32) })] });
    release({ ok: true, result: hostRead("workspace.get", 1) });
    await expect(read).rejects.toMatchObject({ reason: "host-changed" });
  });

  it("isolates A → B → A across a new pairing while Connect, a read and a write are pending", async () => {
    const a = hostView({ grant: { repositories: { web: ["read", "run-agent"] } } });
    const b = hostView({ hostId: HOST_B, name: a.name, pairing: "b".repeat(32) });
    const pairedAgain = { ...a, pairing: "c".repeat(32) };
    const destinationB = { ...destination, hostId: HOST_B };
    const keyB = remoteWorkspaceKey(destinationB);
    const params = { chatId: CHAT, prompt: "fix it" };
    const uncertain = { ok: false, reason: "uncertain", operationId: WS2 };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let listing!: () => void;
    const refreshing = new Promise<void>(resolve => { listing = resolve; });
    const fake = commands({
      list: vi.fn(async () => {
        listing();
        await held;
        return { enabled: true, hosts: [a, b] };
      }),
      operate: vi.fn(async () => {
        await held;
        return { ...uncertain, result: { detail: "old pairing" } };
      }),
    });
    vi.mocked(fake.read).mockImplementationOnce(async () => {
      await held;
      return { ok: true, result: hostRead("workspace.get", 0) };
    });
    const { instance } = bridge({ hosts: [{ ...a, connected: false }, b], commands: fake });
    const { runtime, untouched } = client();
    setRemoteRouter(instance);
    try {
      const connecting = instance.connect(HOST_A);
      instance.apply({ kind: "hosts", enabled: true, hosts: [a, b] });
      await refreshing;
      const oldRead = instance.workspace(remoteKey);
      await vi.waitFor(() => expect(fake.read).toHaveBeenCalledTimes(1));
      const write = instance.operate(destination, "AGENT_PROMPT", params);
      await vi.waitFor(() => expect(fake.operate).toHaveBeenCalled());
      expect(fake.operate).toHaveBeenCalledExactlyOnceWith(HOST_A, "AGENT_PROMPT", destination, params);

      const readB = instance.workspace(keyB);
      instance.apply({ kind: "hosts", enabled: true, hosts: [pairedAgain, b] });
      const newRead = instance.workspace(remoteKey);
      expect(await readB).toMatchObject({ key: keyB, hostId: HOST_B, workspaceId: WS, branch: "zeros/1" });
      expect(await newRead).toMatchObject({ key: remoteKey, hostId: HOST_A, workspaceId: WS, branch: "zeros/2" });

      release();
      await expect(oldRead).rejects.toMatchObject({ code: "REMOTE_REFUSED", reason: "host-changed" });
      expect(await write).toEqual(uncertain);
      await connecting;
      expect(instance.host(HOST_A)).toEqual(pairedAgain);
      expect(instance.host(HOST_B)).toEqual(b);
      expect(await bridgeWorkspaceGet(runtime, remoteKey)).toMatchObject({ id: remoteKey, branch: "zeros/3" });
      expect(fake.connect).toHaveBeenCalledExactlyOnceWith(HOST_A);
      expect(fake.list).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fake.read).mock.calls).toEqual([
        [HOST_A, "workspace.get", destination, {}],
        [HOST_B, "workspace.get", destinationB, {}],
        [HOST_A, "workspace.get", destination, {}],
        [HOST_A, "workspace.get", destination, {}],
      ]);
      expect(fake.operate).toHaveBeenCalledTimes(1);
      expect(fake.retry).not.toHaveBeenCalled();
      untouched();
    } finally { runtime.dispose(); }
  });

  it("keeps a read whose host report did not change, while another host's did", async () => {
    let release!: (value: { ok: boolean; result?: unknown }) => void;
    const { instance } = bridge({
      hosts: [hostView(), hostView({ hostId: HOST_B })],
      commands: commands({ read: vi.fn(() => new Promise<{ ok: boolean; result?: unknown }>(resolve => { release = resolve; })) }),
    });
    const read = instance.workspace(remoteKey);
    await vi.waitFor(() => expect(release).toBeDefined());
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView(), hostView({ hostId: HOST_B, connected: false, state: "unreachable" })] });
    release({ ok: true, result: hostRead("workspace.get", 1) });
    expect((await read).key).toBe(remoteKey);
  });

  it("drop a host list asked for before a newer report, such as a revocation", async () => {
    let release: (value: { enabled: boolean; hosts: RemoteHostView[] }) => void = () => {};
    const { instance } = bridge({ commands: commands({ list: vi.fn(() => new Promise<{ enabled: boolean; hosts: RemoteHostView[] }>(resolve => { release = resolve; })) }) });
    const refreshed = instance.refresh();
    // Main reports the host gone (revoked) while the list is in flight; the list still shows it.
    instance.apply({ kind: "hosts", enabled: true, hosts: [] });
    release({ enabled: true, hosts: [hostView()] });
    await refreshed;
    expect(instance.host(HOST_A)).toBeUndefined();
    await expect(instance.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("connect only on the explicit Connect, and refresh the hosts after it", async () => {
    const { instance, fake } = bridge({ hosts: [hostView({ connected: false })] });
    await expect(instance.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(fake.connect).not.toHaveBeenCalled();
    expect(await instance.connect(HOST_A)).toEqual({ ok: true });
    expect(fake.list).toHaveBeenCalledTimes(1);
    expect((await instance.workspace(remoteKey)).key).toBe(remoteKey);
  });
});

describe("shared workspace chat reads", () => {
  it("qualifies host history and refuses mixed destinations before dispatch", async () => {
    const { runtime, untouched } = client();
    const read = vi.fn<RemoteHostCommands["read"]>();
    const { instance } = bridge({ commands: commands({ read }) });
    setRemoteRouter(instance);
    const scope = { workspaceId: WS, bindingGeneration: 3 };
    const seed = { chatId: CHAT, seq: 7, prompt: "first", answered: true };
    const row = { chatId: CHAT, title: "Title", summary: "first", agentId: null, userMessageCount: 2, lastMessageAt: 5 };
    try {
      for (const id of ["local", remoteScopedId({ hostId: HOST_B, workspaceId: WS }, CHAT), remoteScopedId({ hostId: HOST_A, workspaceId: WS2 }, CHAT)]) {
        await expect(bridgeChatTitleSeeds(runtime, [chatKey, id], remoteKey)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
        await expect(bridgeChatSummaries(runtime, remoteKey, id)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      }
      await expect(bridgeChatTitleSeeds(runtime, [...Array(50).fill(chatKey), "local"])).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      await expect(bridgeChatTitleSeeds(runtime, [...Array(50).fill("local"), chatKey])).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      await expect(bridgeChatTitleSeedsByOwner(runtime, [chatKey])).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      await expect(bridgeChatSummaries(runtime, remoteKey + "/sub")).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      expect(read).not.toHaveBeenCalled();
      read.mockResolvedValueOnce({ ok: true, result: { ...scope, seeds: [seed] } });
      expect(await bridgeChatTitleSeeds(runtime, [chatKey], remoteKey)).toEqual([
        { chatId: chatKey, messageId: [HOST_A, WS, 3, CHAT, 7].join(":"), prompt: "first", answered: true },
      ]);
      read.mockResolvedValueOnce({ ok: true, result: { ...scope, summaries: [row] } });
      expect(await bridgeChatSummaries(runtime, remoteKey)).toEqual([
        { ...row, chatId: chatKey, folder: remoteKey, summaryAt: 0, agentName: null },
      ]);
      expect(read.mock.calls).toEqual([
        [HOST_A, "chats.titleSeeds", destination, { chatIds: [CHAT] }],
        [HOST_A, "chats.summariesForFolder", destination, {}],
      ]);
      read.mockResolvedValueOnce({ ok: true, result: { ...scope, workspaceId: WS2, seeds: [seed] } });
      await expect(bridgeChatTitleSeeds(runtime, [chatKey])).rejects.toMatchObject({ reason: "invalid-response" });
      read.mockResolvedValueOnce({ ok: true, result: { ...scope, summaries: [row] } });
      await expect(bridgeChatSummaries(runtime, remoteKey, chatKey)).rejects.toMatchObject({ reason: "invalid-response" });
      read.mockResolvedValueOnce({ ok: false, reason: "not-available" });
      await expect(bridgeChatSummaries(runtime, remoteKey)).rejects.toMatchObject({ reason: "not-available" });
      untouched();
    } finally { runtime.dispose(); }
  });
});

describe("remote sends and batches", () => {
  it("refuses a remote send, and a batch with a remote row, without any part reaching Local or Cloud", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    try {
      expect(() => runtime.send({ type: "AGENT_CANCEL", agentId: "codex", sessionId: remoteKey } as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      const localRow = { id: "local-chat", folder: "/Users/me/web", updatedAt: 1 };
      const batch = { type: "WORKSPACE_REQUEST", op: "chats.bulkUpsert", params: { chats: [localRow, { ...localRow, id: "c2", folder: remoteKey }] } };
      await expect(runtime.request(batch as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      await expect(runtime.requestConnected(batch as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      untouched();
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });
});

describe("with the router installed, Local and Cloud are unchanged; without it, gate 0 stands", () => {
  it("sends Local requests to the Local engine and Cloud requests to their peer", async () => {
    const { runtime, localRequest, request, open } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "workspace.get", result: {} } as unknown as BridgeMessage);
    try {
      await runtime.request({ type: "WORKSPACE_REQUEST", op: "workspace.get", params: { workspaceId: "/Users/me/web" } } as never);
      expect(localRequest).toHaveBeenCalledTimes(1);
      await runtime.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: cloudWorkspaceKey(cloud) } } as never);
      expect(open).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "git.status" }), 5000);
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });

  it("refuses a remote request as before once the router is gone", async () => {
    const { runtime, untouched } = client();
    const { instance, fake } = bridge();
    setRemoteRouter(instance);
    setRemoteRouter(null);
    try {
      await expect(runtime.request(getWorkspace as never)).rejects.toMatchObject({ message: REMOTE_UNAVAILABLE_MESSAGE, code: "REMOTE_UNAVAILABLE" });
      await expect(runtime.requestConnected(getWorkspace as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      // An op named like an Object.prototype member is still an ordinary refusal.
      await expect(runtime.request({ ...getWorkspace, op: "constructor" } as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      untouched();
      expect(fake.read).not.toHaveBeenCalled();
    } finally { runtime.dispose(); }
  });
});

describe("routing follows the effective gate", () => {
  function runtime(active = true) {
    const fake = commands();
    const listeners: Array<(message: never) => void> = [];
    const unlisten = vi.fn();
    const report = vi.fn(async (_enabled: boolean) => ({}));
    const refused = async () => ({ ok: false, reason: "not-available" });
    const value: RemoteWorkspacesRuntime = {
      commands: fake,
      pairing: {
        sshIdentity: refused, scanSshHost: refused, pair: refused, answer: refused, cancel: refused,
        pairings: refused, recover: refused, abandon: refused, forget: refused,
      },
      report,
      listen: async handler => {
        listeners.push(handler as never);
        return unlisten;
      },
      active: () => active,
    };
    return { value, fake, report, unlisten, emit: (message: unknown) => listeners.forEach(listener => listener(message as never)) };
  }

  it("shows current paired machines, one set up on this Mac too, and never connects a replacement from an old menu", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    try {
      await vi.waitFor(() => expect(remoteMachines()).toHaveLength(1));
      expect(rt.fake.connect).not.toHaveBeenCalled();
      const offline = hostView({ connected: false });
      rt.emit({ kind: "hosts", enabled: true, hosts: [offline, hostView({ hostId: HOST_B, name: "studio", carrier: "local" })] });
      expect(remoteMachines()).toEqual([{ hostId: HOST_A, name: offline.name, pairing: offline.pairing, connected: false },
        { hostId: HOST_B, name: "studio", pairing: PAIRING, connected: true, local: true }]);
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...offline, expired: true }] });
      expect(remoteMachines()[0]?.expired).toBe(true);
      const first = remoteMachines()[0]!;
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...offline, pairing: "different" }] });
      await connectMachine(first);
      expect(rt.fake.connect).not.toHaveBeenCalled();
      await connectMachine(remoteMachines()[0]!);
      expect(rt.fake.connect).toHaveBeenCalledExactlyOnceWith(HOST_A);
      expect(remoteMachines()[0]?.connected).toBe(true);
      rt.emit({ kind: "hosts", enabled: false, hosts: [offline] });
      expect(remoteMachines()).toEqual([]);
    } finally { stop(); }
    expect(remoteMachines()).toEqual([]);
  });

  it("says that an administrator took the access, then that they were added again, until the person closes it or adds the computer", async () => {
    const rt = runtime(), info = vi.spyOn(toast, "info"), dismiss = vi.spyOn(toast, "dismiss").mockImplementation(() => {});
    const stop = startRemoteWorkspaces(rt.value);
    try {
      await vi.waitFor(() => expect(remoteMachines()).toHaveLength(1));
      const host = hostView({ connected: true });
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...host, noAccess: true }] });
      rt.emit({ kind: "access-ended", hostId: HOST_A });
      expect(info).toHaveBeenCalledExactlyOnceWith(`Your account no longer has access to ${host.name}. Ask its administrator.`, { id: `remote-access:${HOST_A}`, duration: Infinity });
      expect(remoteMachines()[0]).toMatchObject({ connected: true, noAccess: true });
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...host, noAccess: true }] });
      rt.emit({ kind: "access-back", hostId: HOST_A });
      // In place of the first one.
      expect(info).toHaveBeenLastCalledWith(`You have access to ${host.name} again. Ask its administrator for a new invitation, then add it in Settings.`, { id: `remote-access:${HOST_A}`, duration: Infinity });
      expect(dismiss).not.toHaveBeenCalled();
      rt.emit({ kind: "hosts", enabled: true, hosts: [host] });
      expect(dismiss).toHaveBeenCalledExactlyOnceWith(`remote-access:${HOST_A}`);
      expect(remoteMachines()[0]).not.toHaveProperty("noAccess");
    } finally { stop(); info.mockRestore(); dismiss.mockRestore(); }
  });

  it("says that a computer ended this Mac's access, until the person closes it or adds the computer again from there", async () => {
    const rt = runtime(), error = vi.spyOn(toast, "error"), dismiss = vi.spyOn(toast, "dismiss").mockImplementation(() => {});
    const stop = startRemoteWorkspaces(rt.value), id = `remote-access:${HOST_A}`;
    try {
      await vi.waitFor(() => expect(remoteMachines()).toHaveLength(1));
      const host = hostView({ connected: false, organizationId: null, name: "stu\u202edio-linux" }), ended = { ...host, takenOff: true as const, endedBy: "computer" as const };
      rt.emit({ kind: "hosts", enabled: true, hosts: [ended] });
      rt.emit({ kind: "computer-ended", hostId: HOST_A, by: "computer" });
      expect(error).toHaveBeenCalledExactlyOnceWith("studio-linux ended this Mac’s access.", {
        id, duration: Infinity, description: "Its chats and files stay there.", action: { label: "Add again", onClick: expect.any(Function) },
      });
      expect(remoteMachines()).toMatchObject([{ takenOff: true, endedBy: "computer" }]);
      rt.emit({ kind: "hosts", enabled: true, hosts: [ended] });
      expect(dismiss).not.toHaveBeenCalled();
      useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "workspace" });
      error.mock.calls[0]![1]!.action!.onClick();
      expect([askedToAddMachine(), useWorkspaceStore.getState().activePage]).toEqual([HOST_A, "settings"]);
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...host, pairing: "b".repeat(32) }] });
      expect(dismiss).toHaveBeenCalledExactlyOnceWith(id);
    } finally { stop(); askToAddMachine(null); error.mockRestore(); dismiss.mockRestore(); }
  });

  it("says that a computer left the account and takes its row away, but not while this window removes it", async () => {
    const rt = runtime(), info = vi.spyOn(toast, "info"), dismiss = vi.spyOn(toast, "dismiss").mockImplementation(() => {});
    const stop = startRemoteWorkspaces(rt.value), id = `remote-access:${HOST_A}`;
    try {
      await vi.waitFor(() => expect(remoteMachines()).toHaveLength(1));
      const host = hostView({ connected: false, organizationId: null, takenOff: true, endedBy: "account" });
      const end = () => { rt.emit({ kind: "hosts", enabled: true, hosts: [host] }); rt.emit({ kind: "computer-ended", hostId: HOST_A, by: "account" }); };
      await removingHere(HOST_A, async () => end());
      expect(info).not.toHaveBeenCalled();
      end();
      expect(info).toHaveBeenCalledExactlyOnceWith(`${host.name} was removed from your account.`, { id, duration: Infinity });
      // Nor does the account's own list offer it as one to add.
      expect(listed.drop).toHaveBeenLastCalledWith(HOST_A);
      expect(remoteMachines()).toEqual([]);
      rt.emit({ kind: "hosts", enabled: true, hosts: [host] });
      expect(dismiss).not.toHaveBeenCalled();
    } finally { stop(); }
    // Signed out, nothing of this account stays on the screen.
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(id);
    info.mockRestore();
    dismiss.mockRestore();
  });

  it("disconnects a machine that is connected or would connect by itself, and no other", async () => {
    const rt = runtime();
    const disconnect = vi.fn(async (): Promise<{ ok: boolean; reason?: string }> => ({ ok: true }));
    rt.value.commands = { ...rt.fake, disconnect };
    const stop = startRemoteWorkspaces(rt.value);
    try {
      await vi.waitFor(() => expect(remoteMachines()).toHaveLength(1));
      const off = hostView({ connected: false });
      rt.emit({ kind: "hosts", enabled: true, hosts: [off] });
      expect(await disconnectMachine(remoteMachines()[0]!)).toBeUndefined();
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...off, reconnects: true }] });
      const waiting = remoteMachines()[0]!;
      expect(waiting).toMatchObject({ connected: false, reconnects: true });
      rt.emit({ kind: "hosts", enabled: true, hosts: [{ ...off, reconnects: true, pairing: "different" }] });
      expect(await disconnectMachine(waiting)).toBeUndefined();
      expect(disconnect).not.toHaveBeenCalled();
      expect(await disconnectMachine(remoteMachines()[0]!)).toEqual({ ok: true });
      rt.emit({ kind: "hosts", enabled: true, hosts: [hostView()] });
      disconnect.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
      expect(await disconnectMachine(remoteMachines()[0]!)).toEqual({ ok: false, reason: "unavailable" });
      expect(disconnect.mock.calls).toEqual([[HOST_A], [HOST_A]]);
    } finally { stop(); }
  });

  it("requests the selected host inventory without a workspace and rejects extra account data", async () => {
    const read = vi.fn().mockResolvedValueOnce({ ok: true, result: { agents: [], checkedAt: 100 } })
      .mockResolvedValueOnce({ ok: true, result: { agents: [], checkedAt: 101, account: "private" } });
    const { instance } = bridge({ hosts: [hostView({ grant: { repositories: { web: ["read", "run-agent"] } } })], commands: commands({ read }) });
    expect(await instance.agents(HOST_A, { models: true })).toEqual({ agents: [], checkedAt: 100 });
    expect(read).toHaveBeenCalledWith(HOST_A, "agents.list", undefined, { models: true });
    await expect(instance.agents(HOST_A)).rejects.toThrow();
    await expect(instance.agents(HOST_B)).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("consumes the admitted host stream before the connected report and drops it with access", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    const routed = activeRemoteHostBridge()!;
    const order = { bootId: CHAT, sequence: 7 };
    const snapshot = { order, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false };
    const stream = { hostId: HOST_A, stream: WS };
    const sync = { ...stream, kind: "sync", mode: "resynced", seq: 0, snapshot, requests: [] };
    const chunk = {
      ...stream, kind: "event", order: { ...order, sequence: 8 }, seq: 1,
      event: { kind: "update", workspaceId: WS, chatId: CHAT, turnId: CHAT, update: { sessionUpdate: "agent_message_chunk", text: "From host" } },
    };
    try {
      await vi.waitFor(() => expect(routed.host(HOST_A)).toBeDefined());
      rt.emit({ kind: "hosts", enabled: true, hosts: [hostView({ connected: false })] });
      rt.emit(sync);
      rt.emit(chunk);
      expect(routed.content(HOST_A)).toBeNull();
      rt.emit({ kind: "hosts", enabled: true, hosts: [hostView()] });
      expect(routed.content(HOST_A)?.live[CHAT]?.text).toBe("From host");
      expect(routed.content(HOST_B)).toBeNull();
      rt.emit({ ...chunk, seq: 3 });
      rt.emit({ ...chunk, seq: 4 });
      expect(rt.fake.resync).toHaveBeenCalledTimes(1);
      expect(routed.content(HOST_A)).toBeNull();
      rt.emit({ ...sync, stream: CHAT });
      expect(routed.content(HOST_A)?.stream).toBe(CHAT);
      rt.emit({ kind: "hosts", enabled: true, hosts: [hostView({ pairing: "b".repeat(32) })] });
      expect(routed.content(HOST_A)).toBeNull();
      rt.emit(sync);
      rt.emit({ kind: "hosts", enabled: false, hosts: [] });
      rt.emit(chunk);
      expect(routed.content(HOST_A)).toBeNull();
      expect(rt.fake.resync).toHaveBeenCalledTimes(1);
    } finally { stop(); }
    expect(routed.content(HOST_A)).toBeNull();
  });

  it("asks once for a snapshot after a cold replay and never dials an unpaired host", async () => {
    const { instance, fake } = bridge();
    const replay = { kind: "sync", stream: CHAT, seq: 0, mode: "replayed", snapshot: null, requests: [] } as const;
    instance.apply({ ...replay, hostId: HOST_B });
    expect(fake.resync).not.toHaveBeenCalled();
    instance.apply({ ...replay, hostId: HOST_A });
    instance.apply({ ...replay, hostId: HOST_A });
    expect(fake.resync).toHaveBeenCalledTimes(1);
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it("installs the router and tells main on, then removes it before telling main off", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    expect(remoteRouter()).toBeInstanceOf(RemoteHostBridge);
    await vi.waitFor(() => expect(rt.fake.list).toHaveBeenCalled());
    expect(rt.report.mock.calls).toEqual([[true]]);
    const routed = remoteRouter() as RemoteHostBridge;
    await vi.waitFor(() => expect(routed.host(HOST_A)).toBeDefined());
    expect((await routed.workspace(remoteKey)).key).toBe(remoteKey);
    expect(await routed.request(getWorkspace)).toMatchObject({ result: { id: remoteKey, placement: "remote" } });
    stop();
    await expect(routed.request(getWorkspace)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(remoteRouter()).toBeNull();
    expect(rt.report.mock.calls).toEqual([[true], [false]]);
    expect(rt.unlisten).toHaveBeenCalled();
    // A router someone still holds is dead too.
    await expect(routed.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(activeRemoteHostBridge()).toBeNull();
  });

  it("follows main's host reports, and ignores them after teardown", async () => {
    const rt = runtime();
    const stop = startRemoteWorkspaces(rt.value);
    const routed = remoteRouter() as RemoteHostBridge;
    await vi.waitFor(() => expect(routed.host(HOST_A)).toBeDefined());
    rt.emit({ kind: "hosts", enabled: true, hosts: [hostView({ connected: false, state: "unreachable" })] });
    await expect(routed.workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    rt.emit({ kind: "hosts", enabled: true, hosts: [hostView()] });
    expect(routed.host(HOST_A)?.connected).toBe(true);
    stop();
    rt.emit({ kind: "hosts", enabled: true, hosts: [hostView()] });
    expect(routed.host(HOST_A)).toBeUndefined();
  });

  it("refuses at dispatch when the role or flag goes inactive before the component tears down", async () => {
    let active = true;
    const rt = runtime();
    rt.value.active = () => active;
    const stop = startRemoteWorkspaces(rt.value);
    await vi.waitFor(() => expect((remoteRouter() as RemoteHostBridge).host(HOST_A)).toBeDefined());
    active = false;
    await expect((remoteRouter() as RemoteHostBridge).workspace(remoteKey)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(rt.fake.read).not.toHaveBeenCalled();
    stop();
  });
  it("keeps asking for the role while only this computer's host is available", async () => {
    vi.useFakeTimers();
    try {
      const rt = runtime();
      rt.value.retryDelaysMs = [10, 20];
      let read = false;
      rt.report.mockImplementation(async (enabled: boolean) => enabled ? { enabled: true, ...(read ? {} : { reason: "entitlement-unknown" }) } : {});
      const stop = startRemoteWorkspaces(rt.value);
      const asked = () => rt.report.mock.calls.filter(([enabled]) => enabled).length;
      await vi.advanceTimersByTimeAsync(200);
      expect(asked()).toBeGreaterThan(5);
      expect((remoteRouter() as RemoteHostBridge).host(HOST_A)).toBeDefined();
      read = true;
      await vi.advanceTimersByTimeAsync(20);
      const settled = asked();
      await vi.advanceTimersByTimeAsync(200);
      expect(asked()).toBe(settled);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks main again, a bounded number of times, only while main could not read the role", async () => {
    const rt = runtime();
    const answers: Array<Record<string, unknown> | Error> = [
      { enabled: false, reason: "entitlement-unknown" }, new Error("ipc"), { enabled: true },
    ];
    rt.report.mockImplementation(async (enabled: boolean) => {
      if (!enabled) return {};
      const next = answers.shift() ?? { enabled: true };
      if (next instanceof Error) throw next;
      return next;
    });
    rt.value.retryDelaysMs = [0, 0];
    const stop = startRemoteWorkspaces(rt.value);
    const routed = remoteRouter() as RemoteHostBridge;
    await vi.waitFor(() => expect(routed.host(HOST_A)).toBeDefined());
    expect(rt.report.mock.calls).toEqual([[true], [true], [true]]);
    stop();
  });

  it("stops asking after the last retry, and never asks again after a no", async () => {
    for (const answer of [{ enabled: false, reason: "entitlement-unknown" }, { enabled: false, reason: "not-entitled" }]) {
      const rt = runtime();
      rt.report.mockImplementation(async (enabled: boolean) => (enabled ? answer : {}));
      rt.value.retryDelaysMs = [0];
      const stop = startRemoteWorkspaces(rt.value);
      const asked = answer.reason === "entitlement-unknown" ? 2 : 1;
      await vi.waitFor(() => expect(rt.report.mock.calls.length).toBe(asked));
      await new Promise(resolve => setImmediate(resolve));
      expect(rt.report.mock.calls.length, answer.reason).toBe(asked);
      stop();
    }
  });
});

describe("following up a host's stream and uncertain sends through the bridge", () => {
  const sendView = { operationId: WS, operation: "chats.upsert", status: "unconfirmed", sentAt: 1, destination: { kind: "workspace", hostId: HOST_A, workspaceId: WS } };

  it("lists uncertain sends strictly: a reply carrying parameters or an unknown status is refused", async () => {
    for (const bad of [{ ...sendView, params: { prompt: "x" } }, { ...sendView, status: "maybe" }]) {
      const { instance } = bridge({ commands: commands({ uncertain: vi.fn(async () => ({ ok: true, result: { sends: [bad], unreadable: 0, pairing: PAIRING } })) }) });
      await expect(instance.uncertain(HOST_A)).rejects.toMatchObject({ reason: "invalid-response" });
    }
    const { instance } = bridge({ commands: commands({ uncertain: vi.fn(async () => ({ ok: true, result: { sends: [sendView], unreadable: 2, pairing: PAIRING } })) }) });
    expect(await instance.uncertain(HOST_A)).toEqual({ sends: [sendView], unreadable: 2 });
  });

  it("lists and dismisses for a paired host that is not connected, but checks, retries and resyncs only a connected one", async () => {
    const { instance, fake } = bridge({ hosts: [hostView({ connected: false, state: "unreachable" })] });
    expect(await instance.uncertain(HOST_A)).toEqual({ sends: [], unreadable: 0 });
    expect(await instance.dismiss(HOST_A, WS)).toEqual({ ok: true });
    for (const call of [() => instance.checkStatus(HOST_A, WS), () => instance.retry(HOST_A, WS), () => instance.resync(HOST_A)]) {
      await expect(call()).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    }
    expect(fake.checkStatus).not.toHaveBeenCalled();
    expect(fake.retry).not.toHaveBeenCalled();
    expect(fake.resync).not.toHaveBeenCalled();
  });

  it("drops a follow-up that lands after main turned the feature off", async () => {
    let release!: () => void;
    const held = () => new Promise<{ ok: boolean }>(resolve => (release = () => resolve({ ok: true })));
    const { instance } = bridge({ commands: commands({ dismiss: vi.fn(held), uncertain: vi.fn(held) }) });
    for (const call of [() => instance.dismiss(HOST_A, WS), () => instance.uncertain(HOST_A)]) {
      const pending = call();
      instance.apply({ kind: "hosts", enabled: false, hosts: [] });
      release();
      await expect(pending).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      instance.apply({ kind: "hosts", enabled: true, hosts: [hostView()] });
    }
  });
});

describe("remote host list while main revalidates", () => {
  it("keeps the last confirmed list and epoch when main says the list is unknown", async () => {
    let release!: (value: { ok: boolean; result: unknown }) => void;
    const fake = commands({
      list: vi.fn(async () => ({ enabled: true, revalidating: true, hosts: [] })),
      read: vi.fn(() => new Promise<{ ok: boolean; result: unknown }>(resolve => (release = resolve))),
    });
    const { instance } = bridge({ commands: fake });
    const read = instance.workspace(remoteKey);
    await vi.waitFor(() => expect(release).toBeDefined());
    await instance.refresh();
    expect(instance.host(HOST_A)).toEqual(hostView());
    // A reply main held for the decision still lands: the epoch did not move.
    release({ ok: true, result: hostRead("workspace.get", 1) });
    expect((await read).key).toBe(remoteKey);
  });

  it("ends a Connect whose host list came back after the bridge closed", async () => {
    let answer!: (value: { enabled: boolean; hosts: RemoteHostView[] }) => void;
    const fake = commands({ list: vi.fn(() => new Promise<{ enabled: boolean; hosts: RemoteHostView[] }>(resolve => (answer = resolve))) });
    const { instance } = bridge({ commands: fake });
    const connecting = instance.connect(HOST_A);
    await vi.waitFor(() => expect(fake.list).toHaveBeenCalled());
    instance.close();
    answer({ enabled: true, hosts: [hostView()] });
    await expect(connecting).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("never hands back an uncertain list read under a pairing the host no longer has, even after it is paired again", async () => {
    const sendView = { operationId: WS, operation: "chats.upsert", status: "unconfirmed", sentAt: 1, destination: { kind: "workspace", hostId: HOST_A, workspaceId: WS } };
    let release!: (value: { ok: boolean; result: unknown }) => void;
    const uncertain = vi.fn(() => new Promise<{ ok: boolean; result: unknown }>(resolve => (release = resolve)));
    const { instance } = bridge({ commands: commands({ uncertain }) });
    const listing = instance.uncertain(HOST_A);
    // Forgotten, then paired again: the same host id, another pairing, the feature on throughout.
    instance.apply({ kind: "hosts", enabled: true, hosts: [] });
    instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ pairing: "b".repeat(32) })] });
    release({ ok: true, result: { sends: [sendView], unreadable: 0, pairing: PAIRING } });
    await expect(listing).rejects.toMatchObject({ reason: "host-changed" });
    // A list main read under another pairing than the one this window asked about is refused too.
    uncertain.mockImplementation(async () => ({ ok: true, result: { sends: [sendView], unreadable: 0, pairing: PAIRING } }));
    await expect(instance.uncertain(HOST_A)).rejects.toMatchObject({ reason: "host-changed" });
    uncertain.mockImplementation(async () => ({ ok: true, result: { sends: [sendView], unreadable: 0, pairing: "b".repeat(32) } }));
    expect(await instance.uncertain(HOST_A)).toEqual({ sends: [sendView], unreadable: 0 });
  });

  it("drops a resync's reply when the feature goes off while its host list is read again", async () => {
    let answer!: (value: { enabled: boolean; hosts: RemoteHostView[] }) => void;
    const fake = commands({ list: vi.fn(() => new Promise<{ enabled: boolean; hosts: RemoteHostView[] }>(resolve => (answer = resolve))) });
    const { instance } = bridge({ commands: fake });
    const resyncing = instance.resync(HOST_A);
    await vi.waitFor(() => expect(fake.list).toHaveBeenCalled());
    instance.apply({ kind: "hosts", enabled: false, hosts: [] });
    answer({ enabled: true, hosts: [hostView()] });
    await expect(resyncing).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
  });

  it("keeps a status lookup's receipt state, and only that, once the host's access changed while it was out", async () => {
    for (const result of [
      { state: "succeeded", result: { workspaceId: WS } },
      { state: "failed", error: { code: "x", message: "host text" } },
      { state: "accepted" },
      { state: "unknown" },
    ]) {
      let release!: (value: { ok: boolean; result: unknown; operationId: string }) => void;
      const fake = commands({ checkStatus: vi.fn(() => new Promise<{ ok: boolean; result: unknown; operationId: string }>(resolve => (release = resolve))) });
      const { instance } = bridge({ commands: fake });
      const checking = instance.checkStatus(HOST_A, WS);
      instance.apply({ kind: "hosts", enabled: true, hosts: [hostView({ grant: { repositories: { web: ["read", "edit"] } } })] });
      release({ ok: true, result, operationId: WS });
      expect(await checking, result.state).toEqual({ ok: true, operationId: WS, result: { state: result.state } });
    }
  });
});
