import { canonicalRemoteOperationInput } from "@zeros/protocol/remote-host";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, onTestFinished, vi } from "vitest";
import { posixOnly as it } from "./profile-fixtures";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../../db";
import { deleteChat, getChat, setChatWorkspaceResolver, upsertChat } from "../../db/chats";
import { upsertChatMessagesBulk } from "../../db/messages";
import { projectForRoot, removeRepoByRoot, renameRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { getWorkspaceByPath, insertWorkspace, setWorkspaceMeta, setWorkspaceRemoteRestricted, updateWorkspace, WORKSPACE_OWNERSHIP_META_KEY } from "../../git/state";
import { transcriptFileName } from "../../../renderer/features/agent/chat-transcript-attach";
import { longPasteToAttachment } from "../../../renderer/features/agent/composer-editor/long-paste";
import { createForkedChat } from "../../../renderer/features/agent/fork-chat";
import { formatTranscript } from "../../../renderer/features/agent/transcript-format";
import { attachmentFileName } from "../../../../shared/remote-attachment-contract";
import { CredentialTripwire } from "../credential-tripwire";
import { MacWorkspaces, type ProjectSelection } from "../mac-workspaces";

let root: string;
let selected: ProjectSelection | null;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "z-mac-"));
  setZerosDbPathForTesting(join(root, "zeros.db"));
  setChatWorkspaceResolver(folder => getWorkspaceByPath(folder)?.id ?? null);
  selected = null;
});
afterEach(() => {
  vi.useRealTimers();
  setChatWorkspaceResolver(null);
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(root, { force: true, recursive: true });
});

function local(name: string, owner: string | null = null, placement: "local" | "cloud" = "local") {
  const id = "ws_123abc-" + name, repoRoot = join(root, name), folder = join(root, id), canonicalId = randomUUID();
  upsertRepoByRoot({ repoRoot });
  const repositoryId = projectForRoot(repoRoot)!.canonicalId;
  insertWorkspace({ id, canonicalId, repoRoot, repoSlug: name, path: folder, organizationId: owner, placement, agentId: "opencode",
    branch: "work", baseBranch: "main", status: "in-progress", archivedAt: null, createdAt: 1, prNumber: null, prState: null,
    prUrl: null, stashRef: null, lastActiveAt: null });
  const chat = { id: "chat-existing-" + name, folder, agentId: "opencode", model: null, agentName: "OpenCode", title: "Existing",
    effort: "medium", fast: false, permissionMode: "default", lastModeId: null, prePlanModeId: null, additionalDirectories: [],
    createdAt: 1, updatedAt: 2, sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: null };
  upsertChat(chat);
  upsertChat({ ...chat, id: chat.id + "-terminal", kind: "terminal" });
  const write = (text: string) => upsertChatMessagesBulk(chat.id, [{
    kind: "text", msgId: "message", createdAt: 1, payload: JSON.stringify({ id: "message", createdAt: 1, kind: "text", role: "agent", text }),
  }]);
  write(name);
  return { id, repositoryId, canonicalId, repoRoot, chat, write };
}

const catalog = () => new MacWorkspaces(() => selected, new CredentialTripwire());

it("only projects the owner's selected, live personal workspaces, including future ones for All", async () => {
  const a = local("a"), b = local("b"), organization = local("org", randomUUID()), cloud = local("cloud", randomUUID(), "cloud");
  const mac = catalog();
  expect(mac.bindings()).toEqual([]);
  selected = new Set([a.repositoryId, organization.repositoryId, cloud.repositoryId]);
  expect(mac.bindings()).toEqual([{ workspaceId: a.canonicalId, nativeWorkspaceId: a.id, repositoryId: a.repositoryId }]);
  expect(await mac.getWorkspace(b.id)).toBeNull();
  expect(await mac.getWorkspace(a.id, b.repositoryId)).toBeNull();
  expect(await mac.listChats(organization.id)).toEqual([]);
  selected = "all";
  const c = local("later");
  expect(mac.bindings().map(item => item.nativeWorkspaceId).sort()).toEqual([a.id, b.id, c.id]);
  removeRepoByRoot(a.repoRoot);
  expect(await mac.getWorkspace(a.id)).toBeNull();
  expect(await mac.listChats(cloud.id)).toEqual([]);
});

it("names a project as Local does, and finds one that was opened through a link", async () => {
  const a = local("a");
  const link = join(root, "link"), folder = join(root, "real");
  mkdirSync(folder);
  symlinkSync(folder, link);
  const b = local("link");
  expect(projectForRoot(b.repoRoot)!.repoRoot).toBe(folder);
  selected = new Set([b.repositoryId]);
  const mac = catalog();
  expect(mac.bindings()).toEqual([{ workspaceId: b.canonicalId, nativeWorkspaceId: b.id, repositoryId: b.repositoryId }]);
  expect(mac.projectIds()).toEqual([b.repositoryId]);
  expect([a, b].map(({ repositoryId }) => mac.repositoryApproved(repositoryId))).toEqual([false, true]);
  expect(await mac.getWorkspace(b.id)).toMatchObject({ repository: "real" });
  expect(await mac.listChats(b.id)).toHaveLength(1);
  renameRepoByRoot(b.repoRoot, "Web shop");
  expect(await mac.getWorkspace(b.id)).toMatchObject({ repository: "Web shop" });
});

it("maps an existing Local chat to one stable public id and stops history on removal without writing Local", async () => {
  vi.useFakeTimers();
  const a = local("a"), b = local("b");
  selected = new Set([a.repositoryId]);
  const mac = catalog(), notify = vi.fn(), history = mac.openHistory(notify);
  const scope = { workspaceId: a.canonicalId, nativeWorkspaceId: a.id, bindingGeneration: 1 };
  const changes = () => openZerosDb().prepare("SELECT total_changes() AS n").get();
  const before = changes();
  const chats = await mac.listChats(a.id);
  expect(chats).toEqual([{ chatId: expect.stringMatching(/^[a-f0-9-]{36}$/), agentId: "opencode", title: "Existing", updatedAt: 2 }]);
  const chatId = chats[0]!.chatId;
  expect(await catalog().chatWorkspace(chatId)).toBe(a.id);
  expect(await mac.chatWorkspace(a.chat.id)).toBeNull();
  const page = () => history.page(scope, { chatId, limit: 10 }, () => true);
  expect(page()).toMatchObject({ rows: [{ message: { text: "a" } }] });
  expect(history.page({ ...scope, nativeWorkspaceId: b.id }, { chatId, limit: 10 }, () => true)).toBeNull();
  expect(history.page({ ...scope, workspaceId: b.canonicalId }, { chatId, limit: 10 }, () => true)).toBeNull();
  expect(changes()).toEqual(before);
  a.write("later");
  selected = null;
  vi.advanceTimersByTime(1000);
  expect(notify).not.toHaveBeenCalled();
  expect(page()).toBeNull();
  expect(await mac.chatWorkspace(chatId)).toBeNull();
  history.close();
});

it("rechecks the native binding when a chat moves and never leaks a planted value in a title", async () => {
  const a = local("a"), b = local("b");
  selected = "all";
  const wire = new CredentialTripwire();
  const planted = randomUUID().replaceAll("-", "");
  wire.add("fixture", planted);
  upsertChat({ ...a.chat, title: planted });
  const mac = new MacWorkspaces(() => selected, wire);
  const [visible] = await mac.listChats(a.id);
  expect(visible?.title === null).toBe(true);
  const old = visible!.chatId;
  expect(await mac.chatWorkspace(old)).toBe(a.id);
  upsertChat({ ...a.chat, folder: b.chat.folder, title: "Moved" });
  expect(await mac.chatWorkspace(old)).toBeNull();
  expect(mac.resolve(a.id, old)).toBeNull();
  const moved = (await mac.listChats(b.id)).find(chat => chat.title === "Moved");
  expect(moved?.chatId).toBeDefined();
  expect(moved?.chatId).not.toEqual(old);
});

it("respects Local's remote restriction and Design exclusions even after discovery", async () => {
  const a = local("a"), b = local("b");
  selected = "all";
  const mac = catalog();
  const [first] = await mac.listChats(a.id);
  const [second] = await mac.listChats(b.id);
  setWorkspaceRemoteRestricted(a.id, true);
  updateWorkspace(b.id, { viewMode: "design" });
  expect(mac.bindings()).toEqual([]);
  expect(await mac.getWorkspace(b.id)).toBeNull();
  expect(await mac.chatWorkspace(first!.chatId)).toBeNull();
  expect(mac.resolve(b.id, second!.chatId)).toBeNull();
});

it("begins a device's new chat asking before each step, or in this Mac's plan, and changes no existing chat on upsert", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), owner = randomUUID();
  let plan = true;
  const localPorts = { agentDisplayName: (id: string) => id, chatsChanged: vi.fn(), userSettings: () => ({ models: { default_plan_mode: plan,
    permission_preferences: [{ agent: "claude", mode: "bypass" }, { agent: "codex", mode: "full-access" }, { agent: "opencode", mode: "build" }] } }) };
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => "all",
    ports: localPorts as never, tripwire: new CredentialTripwire(), emit: vi.fn() });
  const chatId = randomUUID();
  const request = { chatId, agentId: "claude", title: "First", modeId: "bypass", permissionMode: "danger" };
  const begins = async (agentId: string) => {
    const id = randomUUID();
    await mac.upsertChatIfOwnedOrAbsent(a.id, { ...request, agentId, chatId: id });
    const { lastModeId, permissionMode } = mac.resolve(a.id, id)!;
    return [lastModeId, permissionMode];
  };
  expect(await mac.upsertChatIfOwnedOrAbsent(a.id, request)).toMatchObject({ status: "saved", chat: { chatId, agentId: "claude" } });
  expect(mac.resolve(a.id, chatId)).toMatchObject({ permissionMode: "plan", lastModeId: "plan" });
  expect(await begins("opencode")).toEqual(["plan", "plan"]);
  expect(await begins("codex")).toEqual(["ask", "tool-approval"]);
  plan = false;
  await mac.upsertChatIfOwnedOrAbsent(a.id, { ...request, title: "Replacement" });
  expect(mac.resolve(a.id, chatId)).toMatchObject({ title: "First", lastModeId: "plan" });
  expect(await begins("claude")).toEqual(["default", "tool-approval"]);
  expect(await begins("codex")).toEqual(["ask", "tool-approval"]);
  expect(await begins("opencode")).toEqual(["build", "auto"]);
  expect(localPorts.chatsChanged).toHaveBeenCalledTimes(6);
});

it("has a device's message ask before each step, unless that device may act freely until the message goes out", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), owner = randomUUID(), { controllerId, ...rest } = { controllerId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(), grantEpoch: 1 };
  upsertChat({ ...a.chat, agentId: "claude", permissionMode: "danger", lastModeId: "bypass" });
  let free = false, withdrawn = false;
  const start = vi.fn(async (_input: { asksEachStep?: boolean }, claim: { current(): boolean; dispatch(): boolean }) => {
    if (withdrawn) free = false;
    return claim.current() && claim.dispatch() ? { kind: "accepted" } : { kind: "failed" };
  });
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => "all", tripwire: new CredentialTripwire(), emit: vi.fn(),
    ports: { startTurn: start, liveChat: () => ({ activeTurn: null, modeId: null }), agentConnection: () => ({ connected: true }), userSettings: () => ({}), initializeSnapshot: () => null } as never });
  const [chat] = await mac.listChats(a.id);
  const send = (mayActFreely?: () => boolean) => mac.startTurn({ nativeWorkspaceId: a.id, chatId: chat!.chatId, turnId: randomUUID(), prompt: "hello",
    scope: { ...rest, controllerId, repositoryId: a.repositoryId }, sender: { controllerId, accountId: owner, operationId: randomUUID() },
    authorize: () => true, mayRunCommand: () => true, dispatch: () => true, ...(mayActFreely && { mayActFreely }) });
  const asked = () => start.mock.calls.at(-1)![0].asksEachStep;
  expect(await send()).toBe(true);
  expect(asked()).toBe(true);
  expect(await send(() => free)).toBe(true);
  expect(asked()).toBe(true);
  free = true;
  expect(await send(() => free)).toBe(true);
  expect(asked()).toBe(false);
  withdrawn = true;
  expect(await send(() => free)).toBe(false);
  expect(mac.resolve(a.id, chat!.chatId)).toMatchObject({ lastModeId: "bypass", permissionMode: "danger" });
});

it("takes no Antigravity chat of this Mac from a paired device", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), owner = randomUUID(), chatId = randomUUID();
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => "all",
    ports: { agentDisplayName: (id: string) => id, chatsChanged: vi.fn(), userSettings: () => ({}) } as never, tripwire: new CredentialTripwire(), emit: vi.fn() });
  expect(await mac.upsertChatIfOwnedOrAbsent(a.id, { chatId, agentId: "antigravity", title: "First" })).toEqual({ status: "unbound" });
  expect(mac.resolve(a.id, chatId)).toBeNull();
});

it("admits only the same account and current personal placement, retaining the chat mode at dispatch", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), owner = randomUUID();
  upsertChat({ ...a.chat, permissionMode: "plan", lastModeId: "plan" });
  let account = owner;
  const start = vi.fn(async (input: { turnId: string }, claim: { current(): boolean; dispatch(): boolean; allowsLink?(native: string, id?: string): boolean }) => {
    if (!claim.current() || !claim.dispatch()) return { kind: "failed" };
    return { kind: "accepted", executionId: "session", turnId: input.turnId };
  });
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => account, projects: () => "all",
    ports: { startTurn: start, liveChat: () => ({ activeTurn: null, modeId: null }), agentConnection: () => ({ connected: true }) } as never,
    tripwire: new CredentialTripwire(), emit: vi.fn() });
  const [chat] = await mac.listChats(a.id);
  const scope = { repositoryId: a.repositoryId, hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1 };
  const binding = { ...scope, nativeWorkspaceId: a.id, workspaceId: a.canonicalId, generation: 1 };
  const input = { nativeWorkspaceId: a.id, chatId: chat!.chatId, turnId: randomUUID(), prompt: "hello", scope,
    sender: { controllerId: scope.controllerId, accountId: owner, operationId: randomUUID() },
    canReadWorkspace: (id: string) => id === a.canonicalId,
    authorize: () => true, mayRunCommand: () => true, dispatch: vi.fn(() => true), choice: { modeId: "build", modelId: null } };
  expect(await mac.startTurn({ ...input, sender: { ...input.sender, accountId: randomUUID() } })).toBe(false);
  account = randomUUID();
  expect(await mac.startTurn(input)).toBe(false);
  expect(mac.macOwner.current(a.repositoryId, binding)).toBe(false);
  account = owner;
  expect(await mac.startTurn(input)).toBe(true);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0]![0]).toMatchObject({ chatId: a.chat.id, turnId: input.sender.operationId,
    text: "hello", asksEachStep: true, env: { ZEROS_PERMISSION_MODE: "plan" } });
  const lease = start.mock.calls[0]![1];
  expect(lease.current()).toBe(true);
  const other = local("ungranted");
  expect(lease.allowsLink?.(other.id)).toBe(false);
  expect(lease.allowsLink?.(a.id)).toBe(true);
  expect(lease.allowsLink?.(a.id, a.chat.id)).toBe(true);
  expect(lease.allowsLink?.(a.id, a.chat.id + "-terminal")).toBe(false);
  expect(lease.allowsLink?.(a.id, other.chat.id)).toBe(false);
  openZerosDb().prepare("UPDATE workspaces SET organization_id = ? WHERE id = ?").run(randomUUID(), a.id);
  expect(lease.current()).toBe(false);
  expect(mac.macOwner.current(a.repositoryId, binding)).toBe(false);
  expect(await mac.listChats(a.id)).toEqual([]);
});

it("maps Local busy and Stop to the same public chat and detaches on shutdown", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), owner = randomUUID();
  let busy = true;
  const ports = {
    liveChat: (id: string) => ({ activeTurn: id === a.chat.id && busy ? { turnId: "local" } : null }),
  } as unknown as import("../../local-orchestration/engine-ports").LocalEnginePorts;
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => "all",
    ports, tripwire: new CredentialTripwire(), emit: vi.fn() });
  const [chat] = await mac.listChats(a.id);
  const listener = vi.fn(), detach = mac.macOwner.observe(listener);
  expect(mac.macOwner.busy(chat!.chatId)).toBe(true);
  ports.ownerQueue!(a.chat.id, "stop");
  busy = false;
  ports.ownerQueue!(a.chat.id, "end");
  expect(mac.macOwner.busy(chat!.chatId)).toBe(false);
  expect(listener.mock.calls).toEqual([[chat!.chatId, "stop"], [chat!.chatId, "end"]]);
  detach();
  expect(ports.ownerQueue).toBeUndefined();
});

it("checks one project directly and indexes aliases once for recovery and unknown ids", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const a = local("a"), b = local("b"), owner = randomUUID();
  selected = "all";
  const [known] = await catalog().listChats(a.id);
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => selected,
    ports: {} as never, tripwire: new CredentialTripwire(), emit: vi.fn() });
  const bindings = vi.spyOn(mac, "bindings");
  expect(mac.repositoryApproved(a.repositoryId)).toBe(true);
  expect(bindings).not.toHaveBeenCalled();
  expect(await mac.chatWorkspace(known!.chatId)).toBe(a.id);
  const prepare = vi.spyOn(openZerosDb(), "prepare");
  try {
    expect(await mac.chatWorkspace(randomUUID())).toBeNull();
    expect(await mac.chatWorkspace(randomUUID())).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  } finally { prepare.mockRestore(); }
  selected = new Set([b.repositoryId]);
  expect(mac.repositoryApproved(a.repositoryId)).toBe(false);
  expect(await mac.chatWorkspace(known!.chatId)).toBeNull();
  setWorkspaceRemoteRestricted(b.id, true);
  expect(mac.repositoryApproved(b.repositoryId)).toBe(false);
});

it("gives the listed owner later projects without re-pairing, and forgets the original selection immediately", async () => {
  const { MacEnginePort } = await import("../mac-engine-port");
  const { openHostStateDb } = await import("../host-db");
  const a = local("a"), owner = randomUUID();
  let person = owner, listed = true;
  selected = "all";
  const mac = new MacEnginePort({ accountId: owner, currentAccount: () => owner, projects: () => selected,
    ports: {} as never, tripwire: new CredentialTripwire(), emit: vi.fn() });
  const db = openHostStateDb(join(root, "host.db"), { bootId: randomUUID() });
  try {
    const directory = { machine: { kind: "personal" as const, id: owner }, refusal: () => listed ? null : "device-not-listed" as const,
      member: () => ({ accountId: person, projectId: null, trustedMachine: true, otherWorkspaces: true, capabilities: [] }) };
    const controllers = mac.controllers(db, { hostId: randomUUID(), profileId: randomUUID() }, () => directory);
    expect(() => controllers.register({ deviceKey: Buffer.alloc(32, 2).toString("base64url"),
      displayName: "Other Mac", repositories: { [a.repositoryId]: ["read", "edit"] } })).toThrow(/personal projects/);
    const { controllerId } = controllers.register({ deviceKey: Buffer.alloc(32, 1).toString("base64url"),
      displayName: "Other Mac", repositories: { [a.repositoryId]: ["read", "run-agent"] } });
    const access = () => controllers.grant(controllerId)?.repositories;
    const b = local("later");
    local("company", randomUUID());
    expect(access()).toEqual({ [a.repositoryId]: ["read", "run-agent"], [b.repositoryId]: ["read", "run-agent"] });
    selected = new Set([b.repositoryId]);
    expect(access()).toEqual({ [b.repositoryId]: ["read", "run-agent"] });
    listed = false;
    expect(access()).toEqual({});
    listed = true;
    person = randomUUID();
    expect(access()).toEqual({});
    person = owner;
    expect(controllers.grant(controllerId)?.epoch).toBe(1);
    openZerosDb().prepare("UPDATE workspaces SET organization_id = ? WHERE id = ?").run(randomUUID(), b.id);
    expect(access()).toEqual({});
    selected = "all";
    expect(access()).toEqual({ [a.repositoryId]: ["read", "run-agent"] });
    controllers.revoke(controllerId);
    expect(controllers.grant(controllerId)).toBeUndefined();
    selected = new Set();
    const empty = controllers.register({ deviceKey: Buffer.alloc(32, 3).toString("base64url"),
      displayName: "New Mac", repositories: {}, takesEmptyGrant: true });
    expect(controllers.grant(empty.controllerId)?.repositories).toEqual({});
    selected = "all";
    expect(controllers.grant(empty.controllerId)?.repositories).toEqual({ [a.repositoryId]: ["read", "run-agent"] });
  } finally { db.close(); }
});

async function servedMac() {
  const { composeMacHost } = await import("../mac-host");
  const { loopbackDirectory } = await import("./directory-fixtures");
  const { generateDeviceKey } = await import("../device-keys");
  const { HostDirectoryStore } = await import("../directory-store");
  const { openHostStateDb, ensureHostIdentity } = await import("../host-db");
  const { askDirectoryAt } = await import("../directory-requests");
  const { principalOf } = await import("../controllers");
  const bootId = randomUUID(), owner = randomUUID(), machineId = randomUUID();
  const db = openHostStateDb(join(root, "host.db"), { bootId });
  const identity = ensureHostIdentity(db);
  const signer = generateDeviceKey().signer, deviceKey = generateDeviceKey().signer.publicKey;
  const plane = await loopbackDirectory({ ...identity, hostKey: signer.publicKey }, {
    revision: 1, maxAgeMs: null, projects: [],
    machine: { machineId, kind: "personal", ownerId: owner, trustedPeople: false, offlineHistory: "prohibited" },
    members: [{ accountId: owner, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null,
      devices: [], projects: [] }],
  });
  const a = local("a");
  selected = "all";
  new HostDirectoryStore(db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: owner }, Date.now());
  const relay = { listen: vi.fn(async () => {}), stop: vi.fn(async () => {}), offer: vi.fn() };
  const start = vi.fn(async (message: { turnId: string }, claim: { dispatch(): boolean; settled?(state: "completed" | "cancelled"): void }) => {
    if (!claim.dispatch()) return { kind: "failed" };
    return { kind: "accepted", turnId: message.turnId, executionId: "session" };
  });
  const live = { activeTurn: null as null | { turnId: string; startedAt: number; cancelled: boolean }, executionId: "session", agentId: "opencode" };
  const cards: unknown[] = [], doubted = vi.fn();
  const ports = { startTurn: start, liveChat: () => live, agentConnection: () => ({ connected: true }),
    activeChatIds: () => live.activeTurn ? [a.chat.id] : [], pendingCards: () => cards,
    answerPermission: vi.fn(() => !!cards.shift()), answerQuestion: vi.fn(() => !!cards.shift()),
    cancelTurn: vi.fn(async () => "stopped"), ownerActivity: undefined as undefined | (() => void) };
  const wire = new CredentialTripwire(() => {});
  wire.add("synthetic", "unit-test-private-marker-000000");
  const host = composeMacHost({ db, identity, signer, bootId, root, runtimeDir: root, relay: () => relay, doubted, askDirectory: askDirectoryAt(plane.origin),
    accountId: owner, currentAccount: () => owner, projects: () => selected, ports: ports as never, tripwire: wire });
  const close = async () => {
    await host.stop();
    await plane.close();
    db.close();
  };
  try {
    const principal = principalOf(host.controllers.register({ deviceKey, displayName: "Laptop",
      repositories: { [a.repositoryId]: ["read", "run-agent"] } }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await host.start();
    await vi.waitFor(() => expect(host.directory.refusal(principal.controllerId)).toBe("device-not-listed"));
    plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices: [deviceKey] })) });
    await vi.waitFor(() => expect(host.directory.refusal(principal.controllerId)).toBeNull(), { timeout: 3000 });
    return { host, db, a, identity, principal, ports, live, cards, relay, start, close, plane, doubted };
  } catch (error) {
    await close();
    throw error;
  }
}

it("lets no other device into a Mac while Zeros has paused connections, and leaves its own running chat alone", async () => {
  const { host, principal, plane, doubted, ports, live, close } = await servedMac();
  try {
    live.activeTurn = { turnId: "local", startedAt: 123, cancelled: false };
    ports.ownerActivity?.();
    const list = () => host.adapter.read(principal, { principal, operation: "workspace.list" });
    expect(await list()).toMatchObject({ ok: true });
    doubted.mockClear();
    plane.pause(true);
    await vi.waitFor(async () => expect(await list()).toEqual({ ok: false, reason: "remote-access-paused" }), { timeout: 3000 });
    await vi.advanceTimersByTimeAsync(3300);
    expect(ports.cancelTurn).not.toHaveBeenCalled();
    expect(doubted).not.toHaveBeenCalled();
    expect(host.controllers.grant(principal.controllerId)?.epoch).toBe(1);
  } finally { await close(); }
});

it("serves a Mac's existing and later chats through its signed directory and separate ledger, without direct admission", async () => {
  const { host, db, a, identity, principal, relay, start, close, ports, live, cards } = await servedMac();
  try {
    expect(relay.listen).toHaveBeenCalledOnce();
    expect(host.transport.socketPath).toBeNull();
    const history = host.adapter.openHistory(vi.fn());
    const read = (workspaceId: string, chatId: string) => host.adapter.read(principal, {
      principal, operation: "chats.history", destination: { kind: "workspace", hostId: identity.hostId, workspaceId },
      params: { chatId, limit: 1 },
    }, false, history);
    const [chat] = await host.port.listChats(a.id);
    expect(await read(a.canonicalId, chat!.chatId)).toMatchObject({ ok: true, result: { rows: [{ message: { text: "a" } }] } });
    const input = { operationId: randomUUID(), principal, operation: "AGENT_PROMPT",
      destination: { kind: "workspace" as const, hostId: identity.hostId, workspaceId: a.canonicalId } };
    const params = { chatId: chat!.chatId, prompt: "Remote message" };
    const payloadDigest = createHash("sha256").update(canonicalRemoteOperationInput(input, params)).digest("hex");
    const send = () => host.adapter.operate(principal, { ...input, payloadDigest }, params);
    const reply = await send();
    expect(reply).toMatchObject({ ok: true, result: { state: "started" } });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.calls[0]![0]).toMatchObject({ chatId: a.chat.id, turnId: input.operationId, text: params.prompt });
    expect((await send()).ok).toBe(true);
    expect(start).toHaveBeenCalledOnce();
    live.activeTurn = { turnId: input.operationId, startedAt: 123, cancelled: false };
    cards.push({ id: "mac", turnId: input.operationId, chatId: a.chat.id, type: "permission", executionId: "session", agentId: "opencode",
      permission: { sessionId: "session", toolCall: { title: "Read" }, options: [{ kind: "reject_once", optionId: "no" }] } });
    ports.ownerActivity?.();
    await new Promise(resolve => setImmediate(resolve));
    const turnId = (reply as { result: { turnId: string } }).result.turnId;
    expect(await host.adapter.pendingRequests(principal)).toMatchObject({ result: { requests: [{ turnId }] } });
    cards.length = 0;
    ports.ownerActivity?.();
    await new Promise(resolve => setImmediate(resolve));
    expect(await host.adapter.pendingRequests(principal)).toMatchObject({ result: { requests: [] } });
    live.activeTurn = null;
    start.mock.calls[0]![1].settled!("completed");
    await new Promise(resolve => setImmediate(resolve));
    expect.soft(db.prepare("SELECT COUNT(*) FROM host_transcript").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM host_turn_payers WHERE source = 'machine'").pluck().get()).toBe(1);
    const broken = local("no-space"), b = local("later");
    const { HostWorkspaceBindings } = await import("../bindings");
    const create = HostWorkspaceBindings.prototype.create;
    const fail = vi.spyOn(HostWorkspaceBindings.prototype, "create").mockImplementation(function (this: InstanceType<typeof HostWorkspaceBindings>, item) {
      if (item.workspaceId === broken.canonicalId) throw new Error("Disk full");
      return create.call(this, item);
    });
    const expire = vi.spyOn(host.adapter, "expirePending");
    try {
      await vi.advanceTimersByTimeAsync(3300);
      expect.soft(expire).toHaveBeenCalledTimes(3);
      const [missing] = await host.port.listChats(broken.id);
      expect((await read(broken.canonicalId, missing!.chatId)).ok).toBe(false);
      const [healthy] = await host.port.listChats(b.id);
      expect.soft((await read(b.canonicalId, healthy!.chatId)).ok).toBe(true);
    } finally { fail.mockRestore(); expire.mockRestore(); }
    await vi.advanceTimersByTimeAsync(1000);
    const [restored] = await host.port.listChats(broken.id);
    expect((await read(broken.canonicalId, restored!.chatId)).ok).toBe(true);
    const [next] = await host.port.listChats(b.id);
    expect(await read(b.canonicalId, next!.chatId)).toMatchObject({ ok: true, result: { rows: [{ message: { text: "later" } }] } });
    selected = new Set([b.repositoryId]);
    expect(await read(a.canonicalId, chat!.chatId)).toMatchObject({ ok: false });
    host.refresh();
    expect((await host.adapter.prepareSnapshot(principal)).ok).toBe(true);
    history?.close();
  } finally { await close(); }
});

/** What a paired device asks this Mac to do in one workspace. */
const operating = ({ host, principal, identity, a }: Pick<Awaited<ReturnType<typeof servedMac>>, "host" | "principal" | "identity" | "a">) =>
  (operation: string, params: Record<string, unknown>, operationId: string = randomUUID()) => {
    const input = { operationId, principal, operation, destination: { kind: "workspace" as const, hostId: identity.hostId, workspaceId: a.canonicalId } };
    const payloadDigest = createHash("sha256").update(canonicalRemoteOperationInput(input, params)).digest("hex");
    return host.adapter.operate(principal, { ...input, payloadDigest }, params);
  };

async function activeMac() {
  const fixture = await servedMac();
  const { host, principal, identity, ports, a, live, cards } = fixture;
  const [chat] = await host.port.listChats(a.id);
  const chatId = chat!.chatId;
  const destination = { kind: "workspace" as const, hostId: identity.hostId, workspaceId: a.canonicalId };
  const operate = operating(fixture);
  const sync = async () => {
    ports.ownerActivity?.();
    await new Promise(resolve => setImmediate(resolve));
  };
  const pending = async () => {
    const result = await host.adapter.pendingRequests(principal);
    if (!result.ok) throw new Error(result.reason);
    return (result.result as { requests: Array<{ requestId: string; turnId: string; kind: string; resolverEpoch: number }> }).requests;
  };
  const answer = (request: Awaited<ReturnType<typeof pending>>[number], response: object) => {
    const { requestId, turnId, kind, resolverEpoch } = request;
    return host.adapter.answer(principal, { principal, response, answer: { requestId, turnId, kind, resolverEpoch,
      destination: { hostId: identity.hostId, workspaceId: a.canonicalId } } });
  };
  const permission = (command = "echo hello") => ({
    id: "gate", turnId: "local", chatId: a.chat.id, type: "permission", executionId: "session", agentId: "opencode",
    permission: { sessionId: "session", toolCall: { title: "Bash", kind: "execute", rawInput: { command } },
      options: [{ kind: "allow_always", optionId: "never" }, { kind: "allow_once", optionId: "once" }] },
  });
  live.activeTurn = { turnId: "local", startedAt: 123, cancelled: false };
  cards.push(permission());
  await sync();
  return { ...fixture, sync, pending, answer, operate, chatId, destination, permission };
}

it.each(["typed on the Mac", "sent from a device"])("gives the stored prompt the id its turn's events carry: %s", async kind => {
  const { host, a, principal, live, cards, sync, operate, chatId, destination, close } = await activeMac();
  const { upsertChatMessagesBulk } = await import("../../db/messages");
  const events: Array<{ kind: string }> = [], history = host.adapter.openHistory(event => events.push(event));
  try {
    const read = async (operation: string, params: object) => {
      const answer = await host.adapter.read(principal, { principal, operation, destination, params: { chatId, ...params } }, false, history);
      if (!answer.ok) throw new Error(answer.reason);
      return answer.result as { cursor: string; rows: Array<{ msgId: string; message: { turnId?: string } }> };
    };
    const running = async () => {
      const snapshot = await host.adapter.prepareSnapshot(principal);
      if (!snapshot.ok) throw new Error(snapshot.reason);
      const { transcripts } = (snapshot.capture() as unknown as { result: { transcripts: Array<{ chatId: string; entries: Array<{ turnId: string }> }> } }).result;
      return transcripts.find(item => item.chatId === chatId)?.entries.at(-1)?.turnId;
    };
    live.activeTurn = null;
    cards.length = 0;
    await sync();
    const remote = kind === "sent from a device" ? await operate("AGENT_PROMPT", { chatId, prompt: "Go on" }) : undefined;
    const operation = remote ? (host.port as unknown as { started: Map<string, { operation: string }> }).started.values().next().value!.operation : "user-1";
    const say = (id: string, fields: object) => {
      const payload = { id, kind: "text", role: "user", text: id, createdAt: 200, ...fields };
      return { msgId: id, kind: "text", createdAt: 200, payload: JSON.stringify(payload) };
    };
    // The window stores the prompt first, and a device may read it before the turn is seen.
    upsertChatMessagesBulk(a.chat.id, [say(operation, {})]);
    const { cursor, rows } = await read("chats.history", { limit: 10 });
    expect(rows.at(-1)).toMatchObject({ msgId: operation, message: { text: operation } });
    live.activeTurn = { turnId: operation, startedAt: 200, cancelled: false };
    await sync();
    const turnId = await running();
    expect(turnId).toMatch(/^[0-9a-f-]{36}$/);
    const changed = await read("chats.historyChanges", { since: cursor });
    expect(changed.rows).toMatchObject([{ msgId: operation, message: { turnId } }]);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ kind: "history" })));

    upsertChatMessagesBulk(a.chat.id, [say("steer", { steeredTurnId: operation }), say("answer", { role: "agent", turnId: operation })]);
    expect((await read("chats.historyChanges", { since: changed.cursor })).rows).toMatchObject([
      { msgId: "steer", message: { turnId } }, { msgId: "answer", message: { turnId: operation } },
    ]);
  } finally {
    history?.close();
    await close();
  }
});

it("offers a Local permission once across devices and keeps the original question on the Mac", async () => {
  const { close, a, cards, ports, pending, answer, sync, permission } = await activeMac();
  try {
    const [ask] = await pending();
    expect(ask).toMatchObject({ kind: "permission", title: "Bash: echo hello" });
    expect(await answer(ask!, { decision: "allow" })).toMatchObject({ ok: true });
    expect(await answer(ask!, { decision: "allow" })).toMatchObject({ ok: false });
    expect(ports.answerPermission).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "gate" }),
      { outcome: { outcome: "selected", optionId: "once" } });
    cards.push(permission());
    await sync();
    const [second] = await pending();
    cards.shift(); // The Mac answered before the packet arrived.
    cards.push(permission("another command"));
    expect(await answer(second!, { decision: "allow" })).toMatchObject({ ok: false });
    expect(ports.answerPermission).toHaveBeenCalledOnce();
    cards.splice(0, 1, { id: "question", turnId: "local", chatId: a.chat.id, executionId: "session", agentId: "opencode", type: "question",
      question: { sessionId: "session", nativeRequestId: "native", blocking: true, questions: [
        { id: "q", prompt: "Which?", options: [{ id: "green", label: "Green" }] },
      ] } });
    await sync();
    const [question] = await pending();
    expect(question).toMatchObject({ kind: "question", prompt: "Which?\nChoices: Green" });
    expect(await answer(question!, { text: "Green" })).toMatchObject({ ok: true });
    expect(ports.answerQuestion).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "question" }),
      { outcome: { outcome: "answered", answers: [{ questionId: "q", selectedOptionIds: ["green"] }] } });
    cards.splice(0, 1, { id: "several", turnId: "local", chatId: a.chat.id, executionId: "session", agentId: "opencode", type: "question",
      question: { sessionId: "session", nativeRequestId: "native-2", blocking: true, questions: [
        { id: "q", prompt: "Which?", options: [{ id: "green", label: "Green" }, { id: "red", label: "Red" }], multiSelect: true }, { id: "r", prompt: "Why?", options: [], allowOther: true },
      ] } });
    await sync();
    const [several] = await pending();
    expect(several).toMatchObject({ kind: "question", questions: [{ prompt: "Which?", several: true, other: false }, { prompt: "Why?", choices: [], other: true }] });
    expect(await answer(several!, { answers: [{ choices: [0] }] })).toEqual({ ok: false, reason: "invalid-request" });
    expect(await answer(several!, { answers: [{ choices: [0, 1] }, { choices: [], text: "Both" }] })).toMatchObject({ ok: true });
    expect(ports.answerQuestion).toHaveBeenLastCalledWith(expect.objectContaining({ id: "several" }),
      { outcome: { outcome: "answered", answers: [{ questionId: "q", selectedOptionIds: ["green", "red"] }, { questionId: "r", selectedOptionIds: [], freeText: "Both" }] } });
  } finally { await close(); }
});

it("restores the exact Local turn on reconnect and pauses waiting sends when the other computer stops it", async () => {
  const { close, a, host, principal, live, ports, pending, operate, chatId, destination } = await activeMac();
  try {
    const [ask] = await pending();
    const prepared = await host.adapter.prepareSnapshot(principal);
    if (!prepared.ok) throw new Error("missing snapshot");
    expect(prepared.capture()).toMatchObject({ result: { transcripts: [{ chatId, entries: [{ turnId: ask?.turnId }] }] } });
    expect(await operate("AGENT_PROMPT", { chatId, prompt: "wait" })).toMatchObject({ result: { state: "queued" } });
    const stop = () => operate("AGENT_CANCEL", { chatId, turnId: ask!.turnId });
    expect(await stop()).toMatchObject({ result: { cancelled: true } });
    expect(ports.cancelTurn).toHaveBeenCalledExactlyOnceWith(a.chat.id, "owner");
    expect(await host.adapter.read(principal, { principal, destination, operation: "chats.queue", params: { chatId } }))
      .toMatchObject({ result: { paused: { reason: "stopped" }, waiting: [{ text: "wait" }] } });
    live.activeTurn = { turnId: "local", startedAt: 124, cancelled: false };
    expect(await stop()).toMatchObject({ result: { cancelled: false } });
    expect(ports.cancelTurn).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it("projects a paired Mac interruption on its stored prompt for current sessions only, also after reconnect", async () => {
  const { host, a, db, principal, live, cards, start, sync, operate, chatId, destination, close } = await activeMac();
  const read = async (current: boolean) => {
    const history = host.adapter.openHistory(vi.fn(), current);
    try {
      const result = await host.adapter.read(principal, { principal, operation: "chats.history", destination, params: { chatId, limit: 10 } }, false, history);
      if (!result.ok) throw new Error(result.reason);
      return (result.result as { rows: object[] }).rows.at(-1);
    } finally { history?.close(); }
  };
  try {
    live.activeTurn = null;
    cards.length = 0;
    await sync();
    await operate("AGENT_PROMPT", { chatId, prompt: "first" });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    const [input, claim] = start.mock.calls[0]!, id = input.turnId;
    upsertChatMessagesBulk(a.chat.id, [{ msgId: id, kind: "text", createdAt: 200,
      payload: JSON.stringify({ id, kind: "text", role: "user", createdAt: 200, text: "first" }) }]);
    const original = await read(true);
    const published = vi.spyOn(host.transport, "publish");
    host.adapter.stopQueuedTurns();
    claim.settled!("cancelled");
    expect(published.mock.calls.at(-1)?.[1]).toMatchObject({ kind: "done", interruption: "restart" });
    expect(await read(true)).toMatchObject({ msgId: id, message: { interruption: "restart" } });
    expect(await read(false)).toEqual(original);
    expect(await read(true)).toMatchObject({ msgId: id, message: { interruption: "restart" } });
    expect(db.prepare("SELECT COUNT(*) FROM host_transcript").pluck().get()).toBe(0);
  } finally { await close(); }
});

it("stops the turn of a device that was removed, and drops what it had waiting", async () => {
  const { close, a, db, host, identity, live, cards, operate, chatId, ports, start, principal, sync } = await activeMac();
  try {
    live.activeTurn = null;
    cards.length = 0;
    await sync();
    expect(await operate("AGENT_PROMPT", { chatId, prompt: "first" })).toMatchObject({ result: { state: "started" } });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    live.activeTurn = { turnId: start.mock.calls[0]![0].turnId, startedAt: 125, cancelled: false };
    expect(await operate("AGENT_PROMPT", { chatId, prompt: "second" })).toMatchObject({ result: { state: "queued" } });
    const { macDevices } = await import("../mac-devices");
    expect(macDevices(db, identity, () => host)(principal.controllerId).devices).toEqual([]);
    await vi.waitFor(() => expect(ports.cancelTurn).toHaveBeenCalled());
    expect(new Set(ports.cancelTurn.mock.calls.map(([chat]: unknown[]) => chat))).toEqual(new Set([a.chat.id]));
    live.activeTurn = null;
    start.mock.calls[0]![1].settled!("completed");
    await sync();
    expect(db.prepare("SELECT COUNT(*) FROM host_prompt_states WHERE state = 'queued'").pluck().get()).toBe(0);
    expect(start).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it("withdraws Local questions on deselection without cancelling Local work", async () => {
  const { close, ports, host, answer, pending, cards, sync } = await activeMac();
  try {
    const [ask] = await pending();
    expect(ask).toBeDefined();
    selected = new Set();
    expect(await answer(ask!, { decision: "allow" })).toMatchObject({ ok: false });
    await host.adapter.endTurnsWithoutAccess();
    expect(ports.cancelTurn).not.toHaveBeenCalled();
    expect(ports.answerPermission).not.toHaveBeenCalled();
    await sync();
    selected = "all";
    cards.length = 0;
    await sync();
    expect(await pending()).toEqual([]);
  } finally { await close(); }
});

it("keeps secrets, expired permissions and requests from an earlier turn on the Mac", async () => {
  const { close, a, pending, cards, sync, permission, ports } = await activeMac();
  try {
    cards.splice(0, 1, permission("unit-test-private-marker-000000"),
      { ...permission(), id: "expired", expiresAt: Date.now() - 1 },
      { ...permission(), id: "previous", turnId: "earlier" },
      { ...permission(), id: "auto", permission: { ...permission().permission, autoResolution: "deny" } },
      { id: "question", turnId: "local", chatId: a.chat.id, executionId: "session", agentId: "opencode", type: "question",
        question: { sessionId: "session", blocking: true, questions: [{ id: "q", secret: true, prompt: "Private", options: [] }] } });
    await sync();
    expect(await pending()).toEqual([]);
    expect(ports.cancelTurn).not.toHaveBeenCalled();
    expect(ports.answerPermission).not.toHaveBeenCalled();
  } finally { await close(); }
});

async function sharedCheckout() {
  const fixture = await servedMac(), { host, a, principal, identity, close } = fixture;
  vi.stubEnv("ZEROS_WORKSPACES_DIR", root);
  try {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, stdio: "ignore" });
    git(root, "init", "-b", "main", a.repoRoot);
    writeFileSync(join(a.repoRoot, "file"), "before\n");
    git(a.repoRoot, "add", "file");
    git(a.repoRoot, "commit", "-m", "base");
    const checkout = a.chat.folder;
    git(a.repoRoot, "worktree", "add", "-b", "work", checkout);
    const file = join(checkout, "file");
    writeFileSync(file, "after\n");
    writeFileSync(join(checkout, "untracked"), "private");
    const destination = { kind: "workspace", hostId: identity.hostId, workspaceId: a.canonicalId };
    const read = (operation: string, params = {}) => host.adapter.read(principal, { principal, destination, operation, params });
    return { ...fixture, read, checkout, file, operate: operating(fixture), git: (...args: string[]) => git(checkout, ...args), close: async () => {
      vi.unstubAllEnvs();
      await close();
    } };
  } catch (error) {
    vi.unstubAllEnvs();
    await close();
    throw error;
  }
}

it("shares one tracked list across Mac pages while the checkout is selected and its index is unchanged", async () => {
  const { git, read, checkout, close } = await sharedCheckout();
  const reads = vi.spyOn(await import("../../git/git-exec"), "runGitRead");
  const scans = () => reads.mock.calls.filter(([cwd, args]) => cwd === checkout && args.join(" ") === "ls-files --stage -z --").length;
  try {
    expect(await read("checkout.list", { limit: 1 })).toMatchObject({ result: { paths: ["file"], truncated: false } });
    expect(await read("checkout.list", { offset: 1 })).toMatchObject({ result: { paths: [] } });
    expect(scans()).toBe(1);
    git("add", "untracked");
    expect(await read("checkout.list", { offset: 1 })).toMatchObject({ result: { paths: ["untracked"] } });
    expect(scans()).toBe(2);
    selected = new Set();
    expect((await read("checkout.list", { offset: 1 })).ok).toBe(false);
  } finally {
    reads.mockRestore();
    await close();
  }
});

it("serves tracked files and changes only from a still-shared Mac checkout", async () => {
  const { host, a, read, checkout, file, close } = await sharedCheckout();
  try {
    expect(await read("checkout.list")).toMatchObject({ ok: true, result: { paths: ["file"] } });
    expect(await read("checkout.read", { path: "file" })).toMatchObject({ ok: true, result: { text: "after\n" } });
    expect((await read("checkout.read", { path: "untracked" })).ok).toBe(false);
    expect(await read("git.status")).toMatchObject({ result: { files: [{ path: "file", worktree: "M" }] } });
    expect(await read("git.hasChanges")).toMatchObject({ result: { changed: true } });
    expect(await read("git.changeCounts")).toMatchObject({ result: { all: 1, staged: 0, unstaged: 1, uncommitted: 1 } });
    expect(await read("git.changeLineCounts")).toMatchObject({ result: { additions: 1, deletions: 1 } });
    expect(await read("git.diff", { path: "file" })).toMatchObject({ result: {
      files: [{ path: "file", additions: 1, deletions: 1 }], patch: expect.stringContaining("-before\n+after"),
    } });
    expect((await read("git.branches")).ok).toBe(false);
    const diff = host.port.diff.bind(host.port);
    const moved = vi.spyOn(host.port, "diff").mockImplementationOnce(async (...args) => {
      const value = await diff(...args);
      expect(value?.files).toHaveLength(1);
      selected = new Set();
      return value;
    });
    expect((await read("git.diff")).ok).toBe(false);
    expect(moved).toHaveBeenCalledOnce();
    expect(selected).toEqual(new Set());
    expect(await diff(a.id, a.repositoryId, { maxBytes: 2000, maxFiles: 1 })).toBeNull();
    selected = "all";
    rmSync(file);
    linkSync(join(checkout, "untracked"), file);
    expect((await read("checkout.read", { path: "file" })).ok).toBe(false);
    rmSync(file);
    symlinkSync(join(checkout, "untracked"), file);
    expect((await read("checkout.read", { path: "file" })).ok).toBe(false);
    rmSync(join(checkout, ".git"));
    expect((await read("git.status")).ok).toBe(false);
  } finally { await close(); }
});

it("reads a Mac workspace after an agent switches and renames the checked-out branch", async () => {
  const { git, read, checkout, close } = await sharedCheckout();
  try {
    for (const args of [["switch", "-c", "feature"], ["branch", "-m", "renamed"]]) {
      git(...args);
      expect(await read("checkout.read", { path: "file" })).toMatchObject({ ok: true, result: { text: "after\n" } });
      expect(await read("git.status")).toMatchObject({ ok: true, result: { files: [{ path: "file" }] } });
      expect(await read("git.diff")).toMatchObject({ ok: true, result: { patch: expect.stringContaining("+after") } });
      expect(getWorkspaceByPath(checkout)?.branch).toBe("work");
    }
  } finally { await close(); }
});

it("shows a changed tracked link alongside a regular diff without following that link", async () => {
  const { git, read, checkout, close } = await sharedCheckout();
  try {
    const link = join(checkout, "link");
    symlinkSync("file", link);
    git("add", "link");
    git("commit", "-m", "link");
    rmSync(link);
    symlinkSync("untracked", link);
    const reply = await read("git.diff");
    expect(reply).toMatchObject({ ok: true, result: { files: [{ path: "file" }, { path: "link" }],
      patch: expect.stringContaining("+untracked") } });
    expect(JSON.stringify(reply)).not.toContain("private");
    expect((await read("checkout.read", { path: "link" })).ok).toBe(false);
  } finally { await close(); }
});

it("rechecks after an index rewrite during a Mac status read and gives up after three tries", async () => {
  const { git, read, close } = await sharedCheckout();
  const worktree = await import("../../git/worktree");
  const verify = worktree.workspaceOwnsManagedCheckout;
  let rewrites = 2;
  const check = vi.spyOn(worktree, "workspaceOwnsManagedCheckout").mockImplementation(async (...args) => {
    const result = await verify(...args);
    if (rewrites-- > 0) git("update-index", "--force-write-index");
    return result;
  });
  try {
    expect(await read("git.status")).toMatchObject({ ok: true, result: { files: [{ path: "file" }] } });
    expect(check).toHaveBeenCalledTimes(3);
    rewrites = 4;
    check.mockClear();
    expect((await read("git.status")).ok).toBe(false);
    expect(check).toHaveBeenCalledTimes(3);
  } finally {
    check.mockRestore();
    await close();
  }
});

it("tells a device that has a workspace open once a chat in it was named, and nothing for a message", async () => {
  const { host, a, close } = await servedMac(), told = vi.spyOn(host.transport, "workspaceChanged");
  const second = async () => {
    vi.advanceTimersByTime(1_000);
    await new Promise(resolve => setTimeout(resolve, 20));
  };
  try {
    a.write("more");
    await second();
    expect(told).not.toHaveBeenCalled();
    upsertChat({ ...a.chat, title: "Fix the login" });
    for (let n = 0; n < 3; n += 1) await second();
    expect(told).toHaveBeenCalledExactlyOnceWith(a.canonicalId);
    // Renamed in this Mac's own window.
    told.mockClear();
    updateWorkspace(a.id, { title: "Login" });
    for (let n = 0; n < 3; n += 1) await second();
    expect(told).toHaveBeenCalledExactlyOnceWith(a.canonicalId);
  } finally { await close(); }
});

it("takes a chat's new name from a paired device and tells its own window, but no workspace's", async () => {
  const { host, a, identity, principal, ports, close } = await servedMac(), chatsChanged = vi.fn();
  Object.assign(ports, { chatsChanged });
  const send = (operation: string, params: Record<string, unknown>) => {
    const input = { operationId: randomUUID(), principal, operation, destination: { kind: "workspace" as const, hostId: identity.hostId, workspaceId: a.canonicalId } };
    return host.adapter.operate(principal, { ...input, payloadDigest: createHash("sha256").update(canonicalRemoteOperationInput(input, params)).digest("hex") }, params);
  };
  try {
    const [chat] = await host.port.listChats(a.id), before = getChat(a.chat.id)!;
    expect(await send("chats.rename", { chatId: chat!.chatId, title: "Fix the login" })).toMatchObject({ ok: true });
    expect(getChat(a.chat.id)).toEqual({ ...before, title: "Fix the login", updatedAt: expect.any(Number) });
    expect(chatsChanged).toHaveBeenCalledExactlyOnceWith([a.chat.id]);
    expect(await send("chats.rename", { chatId: randomUUID(), title: "Nobody's" })).toMatchObject({ ok: false });
    expect(await send("workspace.rename", { title: "Login" })).toMatchObject({ ok: false, reason: "not-available" });
    const state = (name: string) => host.adapter.operationCatalog().operations.find(row => row.operation === name)?.state;
    expect([state("chats.rename"), state("workspace.rename")]).toEqual(["available", "unavailable"]);
  } finally { await close(); }
});

const PICTURE = Buffer.from("a picture, for all that the Mac knows"), files = ".context/attachments";

/** The pieces one file is sent in, and what a message keeps of it. */
function fileOf(bytes = PICTURE, name = "plan.png", mimeType = "image/png") {
  const attachmentId = randomUUID(), shown = { attachmentId, name, mimeType, size: bytes.length };
  return { ...shown, shown, piece: (offset = 0, length = bytes.length) => ({ ...shown, digest: createHash("sha256").update(bytes).digest("hex"),
    offset, encoding: "base64", base64: bytes.subarray(offset, offset + length).toString("base64") }) };
}

/** This Mac with one real checkout, the chat in it, and how a device sends a file and a message. */
async function macWithFiles() {
  const mac = await sharedCheckout(), [chat] = await mac.host.port.listChats(mac.a.id), chatId = chat!.chatId;
  const attach = async (file = fileOf()) => {
    expect(await mac.operate("chats.attach", file.piece())).toMatchObject({ ok: true, result: { state: "attached" } });
    return file;
  };
  const say = (prompt: string, ids?: string[], operationId?: string) => mac.operate("AGENT_PROMPT", { chatId, prompt, ...(ids && { attachments: ids }) }, operationId);
  const lies = (file: ReturnType<typeof fileOf>) => join(mac.checkout, files, file.attachmentId, attachmentFileName(file.name));
  const staged = () => existsSync(join(root, "uploads")) ? readdirSync(join(root, "uploads")) : [];
  return { ...mac, chatId, attach, say, lies, staged, starts: () => mac.start.mock.calls.map(([input]) => input as { turnId: string; text: string; presentation?: unknown }) };
}

it("takes a file from a paired device, tells the agent where it lies, and shows the Mac's own chat the person's words and the file", async () => {
  const mac = await macWithFiles();
  try {
    const offered = new Map(mac.host.adapter.operationCatalog().operations.map(row => [row.operation, row.state]));
    expect(["chats.attach", "chats.detach", "chats.attachment", "chats.attachments"].map(name => offered.get(name))).toEqual(Array(4).fill("available"));
    const picture = fileOf(), operationId = randomUUID();
    expect(await mac.operate("chats.attach", picture.piece(0, 0))).toMatchObject({ ok: true, result: { state: "receiving", received: 0 } });
    expect(await mac.operate("chats.attach", picture.piece(0, 10))).toMatchObject({ ok: true, result: { state: "receiving", received: 10 } });
    // Half a file waits in the Mac's own folder, never in the project.
    expect(existsSync(join(mac.checkout, files))).toBe(false);
    expect(mac.staged()).toHaveLength(2);
    expect(await mac.operate("chats.attach", picture.piece(10))).toMatchObject({ ok: true, result: { state: "attached" } });
    expect(readFileSync(mac.lies(picture)).equals(PICTURE)).toBe(true);
    expect(mac.staged()).toEqual([]);
    // What keeps it out of the work lies in its own folder, and says nothing about the Mac's own attachments.
    expect(readdirSync(join(mac.checkout, files))).toEqual([picture.attachmentId]);
    expect(readdirSync(join(mac.checkout, files, picture.attachmentId)).sort()).toEqual([".gitignore", "plan.png"]);

    expect(await mac.say("What is this?", [picture.attachmentId], operationId)).toMatchObject({ ok: true, result: { state: "started" } });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    const [started] = mac.starts();
    expect(started).toMatchObject({ turnId: operationId, presentation: { displayText: "What is this?", files: [picture.shown] } });
    expect(started!.text).toMatch(/^What is this\?\n\n/);
    expect(started!.text).toContain(`${files}/${picture.attachmentId}/plan.png`);

    expect(await mac.read("chats.attachments", { operationIds: [operationId, randomUUID()] })).toMatchObject({ ok: true, result: { messages: [{ operationId, files: [picture.shown] }] } });
    expect(await mac.read("chats.attachment", { attachmentId: picture.attachmentId, offset: 2, maxBytes: 7 })).toMatchObject({ ok: true,
      result: { size: PICTURE.length, offset: 2, base64: PICTURE.subarray(2, 9).toString("base64") } });
    // A message has it now, so nobody takes it away again.
    expect(await mac.operate("chats.detach", { attachmentId: picture.attachmentId })).toMatchObject({ ok: true, result: { detached: false } });
    expect(existsSync(mac.lies(picture))).toBe(true);
  } finally { await mac.close(); }
});

it("takes a file without a word and a message without a file as before, and lets a file go that nobody sent", async () => {
  const mac = await macWithFiles();
  try {
    const first = await mac.attach(), second = await mac.attach(fileOf(Buffer.from("rows"), "rows.csv", "text/csv"));
    expect(await mac.operate("chats.detach", { attachmentId: first.attachmentId })).toMatchObject({ ok: true, result: { detached: true } });
    expect(readdirSync(join(mac.checkout, files))).toEqual([second.attachmentId]);
    expect(await mac.say("With it", [first.attachmentId])).toMatchObject({ ok: false, error: { code: "attachment-missing" } });
    expect(await mac.say("", [second.attachmentId])).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    expect(mac.starts()[0]).toMatchObject({ presentation: { displayText: "", files: [second.shown] } });
    mac.start.mock.calls[0]![1].settled!("completed");
    expect(await mac.say("Only words")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledTimes(2));
    expect(mac.starts()[1]).toMatchObject({ text: "Only words" });
    expect(mac.starts()[1]).not.toHaveProperty("presentation");
  } finally { await mac.close(); }
});

it("keeps the files of a message that waits for the Mac's own reply, also when its words are changed", async () => {
  const mac = await macWithFiles();
  try {
    const picture = await mac.attach(), operationId = randomUUID();
    mac.live.activeTurn = { turnId: "local", startedAt: 1, cancelled: false };
    expect(await mac.say("Loko at it", [picture.attachmentId])).toMatchObject({ ok: true, result: { state: "queued" } });
    const queue = await mac.read("chats.queue", { chatId: mac.chatId }) as { result: { waiting: { sender: { operationId: string } }[] } };
    expect(await mac.operate("AGENT_PROMPT", { chatId: mac.chatId, prompt: "Look at it", replaces: queue.result.waiting[0]!.sender.operationId }, operationId)).toMatchObject({ ok: true });
    expect(await mac.read("chats.attachments", { operationIds: [operationId] })).toMatchObject({ result: { messages: [{ files: [picture.shown] }] } });
    expect(mac.start).not.toHaveBeenCalled();
    mac.live.activeTurn = null;
    mac.host.adapter.workspaceChanged();
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    expect(mac.starts()[0]).toMatchObject({ turnId: operationId, presentation: { displayText: "Look at it", files: [picture.shown] } });
    expect(mac.starts()[0]!.text).toContain(`${files}/${picture.attachmentId}/plan.png`);
  } finally { await mac.close(); }
});

it.each<[string, "attached" | "restart" | null, (mac: Awaited<ReturnType<typeof macWithFiles>>) => (() => void) | void]>([
  ["its project isn't shared any more", "attached", () => { selected = new Set(); return () => { selected = "all"; }; }],
  ["the workspace went to an organization", "attached", mac => {
    const move = (to: string | null) => openZerosDb().prepare("UPDATE workspaces SET organization_id = ? WHERE id = ?").run(to, mac.a.id);
    move(randomUUID());
    return () => { move(null); };
  }],
  // The Mac only finds that out with the whole file in its hands.
  ["another folder lies where it was", "restart", mac => {
    renameSync(mac.checkout, mac.checkout + "-before");
    mkdirSync(mac.checkout);
    return () => { rmSync(mac.checkout, { recursive: true }); renameSync(mac.checkout + "-before", mac.checkout); };
  }],
  ["the device was removed", null, mac => { mac.host.controllers.revoke(mac.principal.controllerId); }],
])("takes no more of a file once %s, and leaves nothing of it in the project", async (_why, then, end) => {
  const mac = await macWithFiles();
  try {
    const sent = await mac.attach(), picture = fileOf();
    expect(await mac.operate("chats.attach", picture.piece(0, 10))).toMatchObject({ ok: true });
    const again = end(mac);
    expect((await mac.operate("chats.attach", picture.piece(10))).ok).toBe(false);
    expect((await mac.operate("chats.attach", fileOf().piece())).ok).toBe(false);
    expect((await mac.read("chats.attachment", { attachmentId: sent.attachmentId, offset: 0, maxBytes: 5 })).ok).toBe(false);
    expect(existsSync(mac.lies(picture))).toBe(false);
    if (!again) return;
    again();
    expect(await mac.operate("chats.attach", picture.piece(10))).toMatchObject({ ok: true, result: { state: then } });
    await mac.attach(picture);
    expect(await mac.read("chats.attachment", { attachmentId: sent.attachmentId, offset: 0, maxBytes: 5 })).toMatchObject({ ok: true });
  } finally { await mac.close(); }
});

it("puts no file there when access ends in the very moment it is whole", async () => {
  const mac = await macWithFiles(), verify = mac.host.port.proven.bind(mac.host.port), proven = vi.spyOn(mac.host.port, "proven");
  try {
    const picture = fileOf();
    expect(await mac.operate("chats.attach", picture.piece(0, 10))).toMatchObject({ ok: true });
    proven.mockImplementationOnce(async at => {
      const answer = await verify(at);
      expect(answer).not.toBeNull();
      selected = new Set();
      return answer;
    });
    expect((await mac.operate("chats.attach", picture.piece(10))).ok).toBe(false);
    expect(existsSync(join(mac.checkout, files))).toBe(false);
  } finally { await mac.close(); }
});

/** Workspaces of a Mac whose files it doesn't show another device. Its own chat attaches files in each. */
it.each<[string, (() => void) | null, ((mac: Awaited<ReturnType<typeof macWithFiles>>) => void) | null]>([
  ["a worktree that another tool made and Zeros only opened", null, mac => { setWorkspaceMeta(mac.a.id, WORKSPACE_OWNERSHIP_META_KEY, "adopted"); }],
  ["a project that was opened through a link", () => { mkdirSync(join(root, "real")); symlinkSync(join(root, "real"), join(root, "a")); }, null],
  ["a worktree that is reached through a link", null, mac => { renameSync(mac.checkout, join(root, "moved")); symlinkSync(join(root, "moved"), mac.checkout); }],
  ["a worktree with another project in it", null, mac => { mkdirSync(join(mac.checkout, "inner")); upsertRepoByRoot({ repoRoot: join(mac.checkout, "inner") }); }],
])("takes a long paste, which the other computer's box makes a file of, in %s", async (_which, before, then) => {
  before?.();
  const mac = await macWithFiles();
  try {
    then?.(mac);
    const text = "words ".repeat(600), box = longPasteToAttachment(text, { agentName: null, agentSupportsImage: false, modelId: null, computer: true });
    const paste = await mac.attach(fileOf(Buffer.from(await box.sourceFile!.arrayBuffer()), box.name, box.mimeType));
    expect(readFileSync(mac.lies(paste), "utf8")).toBe(text);
    expect(await mac.say("Shorten this", [paste.attachmentId])).toMatchObject({ ok: true, result: { state: "started" } });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    expect(mac.starts()[0]!.text).toContain(`${files}/${paste.attachmentId}/${attachmentFileName(paste.name)}`);
    expect(await mac.read("chats.attachment", { attachmentId: paste.attachmentId, offset: 0, maxBytes: 5 })).toMatchObject({ ok: true, result: { size: text.length } });
    const other = await mac.attach();
    expect(await mac.operate("chats.detach", { attachmentId: other.attachmentId })).toMatchObject({ ok: true, result: { detached: true } });
    expect(existsSync(mac.lies(other))).toBe(false);
  } finally { await mac.close(); }
});

it("keeps a device's file out of what an agent commits, and changes nothing for the Mac's own", async () => {
  const mac = await macWithFiles(), status = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: mac.checkout, encoding: "utf8" }).trim().split("\n");
  try {
    const own = join(files, "own-attachment", "own.png");
    mkdirSync(join(mac.checkout, files, "own-attachment"), { recursive: true });
    writeFileSync(join(mac.checkout, own), "the Mac's own");
    const before = status(), exclude = () => readFileSync(join(mac.a.repoRoot, ".git", "info", "exclude"), "utf8"), rules = exclude();
    const picture = await mac.attach();
    expect(before).toContain(`?? ${own}`);
    // Files that have the rule's own name, also as a Mac's disk takes it.
    for (const name of [".gitignore", ".GitIgnore"]) {
      const { attachmentId } = await mac.attach(fileOf(Buffer.from("dist\n"), name, "text/plain"));
      expect(readFileSync(join(mac.checkout, files, attachmentId, `_${name}`), "utf8")).toBe("dist\n");
    }
    expect(status()).toEqual(before);
    mac.git("add", "-A");
    mac.git("commit", "-m", "work");
    const committed = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: mac.checkout, encoding: "utf8" });
    expect(committed).toContain(own);
    expect(committed).not.toContain(picture.attachmentId);
    expect(exclude()).toBe(rules);
    expect(readFileSync(mac.lies(picture)).equals(PICTURE)).toBe(true);
    expect(await mac.operate("chats.detach", { attachmentId: picture.attachmentId })).toMatchObject({ result: { detached: true } });
    expect(existsSync(join(mac.checkout, files, picture.attachmentId))).toBe(false);
    // A crash left the rule without a word in it.
    const third = fileOf(), rule = join(mac.checkout, files, third.attachmentId, ".gitignore");
    mkdirSync(join(rule, ".."));
    writeFileSync(rule, "");
    await mac.attach(third);
    expect(readFileSync(rule, "utf8")).toBe("*\n");
    // What an agent put beside it stays, and stays out of the work.
    const second = await mac.attach();
    writeFileSync(join(mac.checkout, files, second.attachmentId, "small.png"), "made by an agent");
    expect(await mac.operate("chats.detach", { attachmentId: second.attachmentId })).toMatchObject({ result: { detached: true } });
    expect(readdirSync(join(mac.checkout, files, second.attachmentId)).sort()).toEqual([".gitignore", "small.png"]);
  } finally { await mac.close(); }
});

it("takes a device's files away with the chat they came for, once it is deleted on the Mac, and no other", async () => {
  const clock = { now: Date.now() };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const mac = await macWithFiles(), { host: { adapter } } = mac;
  try {
    const own = join(mac.checkout, files, "own-attachment", "own.png");
    mkdirSync(join(own, ".."), { recursive: true });
    writeFileSync(own, "the Mac's own");
    // It was forked, but from a chat that is still there.
    const second = { ...mac.a.chat, id: "chat-second", updatedAt: 3, sourceChatId: "chat-third" };
    upsertChat({ ...second, id: "chat-third", sourceChatId: null });
    upsertChat(second);
    const ids = new Map((await mac.host.port.listChats(mac.a.id)).map(row => [mac.host.port.resolve(mac.a.id, row.chatId)!.id, row.chatId]));
    /** Sends to a chat, and ends its turn. As the engine does, the message is in the chat then. */
    const send = async (chat: string, ...sent: ReturnType<typeof fileOf>[]) => {
      const count = mac.start.mock.calls.length, operationId = randomUUID();
      expect(await mac.operate("AGENT_PROMPT", { chatId: ids.get(chat)!, prompt: "Look", attachments: sent.map(file => file.attachmentId) }, operationId)).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(mac.start).toHaveBeenCalledTimes(count + 1));
      const payload = JSON.stringify({ id: operationId, kind: "text", role: "user", text: "Look", attachments: sent.map(file => file.shown) });
      upsertChatMessagesBulk(chat, [{ msgId: operationId, kind: "text", createdAt: 1, payload }]);
      return { settle: () => mac.start.mock.calls[count]![1].settled!("completed"), payload, operationId };
    };
    const [first, copied, other, waiting] = [await mac.attach(), await mac.attach(), await mac.attach(), await mac.attach()];
    (await send(mac.a.chat.id, first)).settle();
    const forked = await send(mac.a.chat.id, copied);
    forked.settle();
    // A chat that goes on from this one shows its messages too.
    upsertChatMessagesBulk(second.id, [{ msgId: "copy", kind: "text", createdAt: 1, payload: forked.payload }]);
    (await send(second.id, other)).settle();
    const running = await send(mac.a.chat.id, waiting);
    const there = () => [first, copied, other, waiting].map(file => existsSync(mac.lies(file)));
    upsertChat({ ...mac.a.chat, archived: true });
    await adapter.expirePending();
    expect(there()).toEqual([true, true, true, true]);
    deleteChat(mac.a.chat.id);
    await adapter.expirePending();
    // Its turn hasn't ended yet, and its agent may still read it.
    expect(there()).toEqual([true, true, true, true]);
    running.settle();
    await vi.waitFor(async () => { await adapter.expirePending(); expect(there()).toEqual([false, true, true, false]); });
    expect([existsSync(own), readdirSync(join(mac.checkout, files)).length]).toEqual([true, 3]);
    const held = () => mac.db.prepare("SELECT attachment_id FROM host_attachments ORDER BY attachment_id").pluck().all();
    expect(held()).toEqual([copied.attachmentId, other.attachmentId].sort());
    // Deleted while this Mac wasn't shared: it is made up for once it is again.
    selected = new Set();
    deleteChat(second.id);
    await adapter.expirePending();
    expect(there()).toEqual([false, true, true, false]);
    selected = "all";
    await vi.waitFor(async () => { clock.now += 61 * 60_000; await adapter.expirePending(); expect(there()).toEqual([false, false, false, false]); });
    expect([existsSync(own), readdirSync(join(mac.checkout, files)), held()]).toEqual([true, ["own-attachment"], []]);
    expect(openZerosDb().prepare("SELECT key FROM janitor_state WHERE key LIKE 'chat-files:%'").all()).toEqual([]);
  } finally { await mac.close(); }
});

/** Chats that show what the deleted one had without naming a file's id: a fork knows where it comes from, and both only have the other's words as a text. */
const goesOn: [string, (from: string, chat: Parameters<typeof upsertChat>[0]) => void][] = [
  ["a fork", (from, chat) => { upsertChat({ ...chat, ...forkOf(from, chat), id: "later" }); }],
  ["a fork of a fork that is gone already", (from, chat) => {
    upsertChat({ ...chat, ...forkOf(from, chat), id: "between" });
    upsertChat({ ...chat, ...forkOf("between", chat), id: "later" });
    deleteChat("between");
  }],
  ...(["concise", "full", "handoff"] as const).map((mode): (typeof goesOn)[number] => [`a chat that has its ${mode} transcript attached`, (_from, chat) => {
    upsertChat({ ...chat, id: "later" });
    const name = transcriptFileName("What is this?", mode), attachmentId = `att-${mode}`;
    upsertChatMessagesBulk("later", [{ msgId: "go-on", kind: "text", createdAt: 3, payload: JSON.stringify({ id: "go-on", kind: "text", role: "user", text: "Go on", createdAt: 3,
      attachments: [{ name, mimeType: "text/plain", kind: "text", delivery: "reference", size: 9, attachmentId, diskPath: `${files}/${attachmentId}/${name}` }] }) }]);
  }]),
];
const forkOf = (from: string, { folder, agentId, agentName, model }: Parameters<typeof upsertChat>[0]) => {
  const { id: _id, sourceChatId } = createForkedChat({ id: from, folder, agentId, agentName, model, title: "First", createdAt: 1, updatedAt: 1 } as Parameters<typeof createForkedChat>[0]);
  return { sourceChatId: sourceChatId! };
};
it.each(goesOn)("keeps the file of a deleted chat for %s, until that one is deleted too", async (_which, later) => {
  const mac = await macWithFiles(), { a: { chat }, host: { adapter } } = mac, operationId = randomUUID();
  try {
    const picture = await mac.attach(), unforked = await mac.attach();
    expect(await mac.say("What is this?", [picture.attachmentId], operationId)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    const said = { id: operationId, kind: "text" as const, role: "user" as const, text: "What is this?", createdAt: 1, attachments: [{ ...picture.shown, kind: "image" as const }] };
    upsertChatMessagesBulk(chat.id, [{ msgId: operationId, kind: "text", createdAt: 1, payload: JSON.stringify(said) }]);
    // All that a fork takes over of the picture.
    const { text } = formatTranscript([said, { id: "answer", kind: "text", role: "agent", text: "A plan.", createdAt: 2 }], "concise");
    expect([text.includes("Attachments: plan.png"), text.includes(picture.attachmentId)]).toEqual([true, false]);
    mac.start.mock.calls[0]![1].settled!("completed");
    later(chat.id, chat);
    // One that a chat sent where nobody goes on from it.
    const alone = { ...chat, id: "alone" };
    upsertChat(alone);
    mac.host.port.chatFiles.note(alone.id, [unforked.attachmentId]);
    deleteChat(chat.id);
    await vi.waitFor(async () => { await adapter.expirePending(); expect(mac.host.port.chatFiles.other(mac.a.canonicalId, picture.attachmentId)).toBe("later"); });
    expect(existsSync(mac.lies(picture))).toBe(true);
    deleteChat("later");
    await adapter.expirePending();
    expect(existsSync(mac.lies(picture))).toBe(false);
    deleteChat(alone.id);
    await adapter.expirePending();
    expect(existsSync(mac.lies(unforked))).toBe(false);
  } finally { await mac.close(); }
});

it.each(["committed", "staged"])("leaves a file in the folder that was %s on purpose when its chat is deleted, and one that Git can't answer for", async how => {
  const clock = { now: Date.now() };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const mac = await macWithFiles(), { host: { adapter, port } } = mac;
  try {
    const [tracked, plain] = [await mac.attach(), await mac.attach()], held = () => mac.db.prepare("SELECT attachment_id FROM host_attachments").pluck().all();
    mac.git("add", "--force", mac.lies(tracked));
    if (how === "committed") mac.git("commit", "-m", "Add the plan");
    const status = () => execFileSync("git", ["status", "--porcelain"], { cwd: mac.checkout, encoding: "utf8" }), before = status();
    port.chatFiles.note(mac.a.chat.id, [tracked.attachmentId, plain.attachmentId]);
    const index = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: mac.checkout, encoding: "utf8" }).trim(), good = readFileSync(index);
    writeFileSync(index, "nothing that Git can read");
    deleteChat(mac.a.chat.id);
    await adapter.expirePending();
    expect([existsSync(mac.lies(tracked)), existsSync(mac.lies(plain)), held()]).toEqual([true, true, expect.arrayContaining([tracked.attachmentId, plain.attachmentId])]);
    writeFileSync(index, good);
    clock.now += 61 * 60_000;
    await adapter.expirePending();
    expect([existsSync(mac.lies(tracked)), existsSync(mac.lies(plain)), held()]).toEqual([true, false, []]);
    expect(status()).toBe(before);
  } finally { await mac.close(); }
});

it("takes the file of a message away that still waited when its chat was deleted", async () => {
  const mac = await macWithFiles(), second = { ...mac.a.chat, id: "chat-second" };
  try {
    upsertChat(second);
    const other = (await mac.host.port.listChats(mac.a.id)).find(row => row.chatId !== mac.chatId)!.chatId;
    const [picture, both] = [await mac.attach(), await mac.attach()], there = () => [picture, both].map(file => existsSync(mac.lies(file)));
    mac.live.activeTurn = { turnId: "local", startedAt: 1, cancelled: false };
    expect(await mac.say("Look at it", [picture.attachmentId, both.attachmentId])).toMatchObject({ ok: true, result: { state: "queued" } });
    // The same file waits in another chat too.
    expect(await mac.operate("AGENT_PROMPT", { chatId: other, prompt: "And you", attachments: [both.attachmentId] })).toMatchObject({ ok: true, result: { state: "queued" } });
    await mac.host.adapter.expirePending();
    expect(there()).toEqual([true, true]);
    deleteChat(mac.a.chat.id);
    await mac.host.adapter.expirePending();
    expect(there()).toEqual([false, true]);
    mac.live.activeTurn = null;
    mac.host.adapter.workspaceChanged();
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    expect(mac.starts()[0]).toMatchObject({ presentation: { displayText: "And you", files: [both.shown] } });
    expect(mac.db.prepare("SELECT attachment_id FROM host_attachments").pluck().all()).toEqual([both.attachmentId]);
  } finally { await mac.close(); }
});

it("starts a turn also when it can't note which chat the file came for", async () => {
  const mac = await macWithFiles();
  try {
    const picture = await mac.attach();
    openZerosDb().exec("CREATE TRIGGER full BEFORE INSERT ON janitor_state BEGIN SELECT RAISE(ABORT, 'full'); END");
    expect(await mac.say("Look", [picture.attachmentId])).toMatchObject({ ok: true, result: { state: "started" } });
    await vi.waitFor(() => expect(mac.start).toHaveBeenCalledOnce());
    expect(await mac.start.mock.results[0]!.value).toMatchObject({ kind: "accepted" });
    expect(existsSync(mac.lies(picture))).toBe(true);
  } finally { await mac.close(); }
});

it("keeps a file's folder proven while the agent works in it, and not once it is another one or isn't shared", async () => {
  const mac = await macWithFiles(), prove = (repositoryId = mac.a.repositoryId) => mac.host.port.proven({ nativeWorkspaceId: mac.a.id, repositoryId });
  try {
    const proof = (await prove())!;
    expect(proof.root).toBe(mac.checkout);
    const holds = () => [proof.owned(), proof.current()];
    mac.git("add", "untracked");
    mac.git("switch", "-c", "feature");
    updateWorkspace(mac.a.id, { branch: "feature" });
    mac.git("commit", "-m", "work");
    mac.git("checkout", "--detach");
    expect(holds()).toEqual([true, true]);
    selected = new Set();
    expect(holds()).toEqual([false, false]);
    selected = "all";
    expect(holds()).toEqual([true, true]);
    const link = join(mac.checkout, ".git"), other = mac.checkout + "-other", away = mac.checkout + "-away";
    // Registered anew with Git, though the folder is the same.
    renameSync(link, away);
    writeFileSync(link, readFileSync(away));
    expect(holds()).toEqual([false, false]);
    renameSync(away, link);
    expect(holds()).toEqual([true, true]);
    // Another folder, though Git takes it for the same.
    mkdirSync(other);
    renameSync(link, join(other, ".git"));
    renameSync(mac.checkout, away);
    renameSync(other, mac.checkout);
    expect(holds()).toEqual([false, false]);
    renameSync(link, join(away, ".git"));
    rmSync(mac.checkout, { recursive: true });
    renameSync(away, mac.checkout);
    expect(holds()).toEqual([true, true]);
    // The same files under the same name, and still not the folder that was proven.
    cpSync(mac.checkout, mac.checkout + "-copy", { recursive: true });
    rmSync(mac.checkout, { recursive: true });
    renameSync(mac.checkout + "-copy", mac.checkout);
    expect(holds()).toEqual([false, false]);
    expect(await prove()).not.toBeNull();
    expect(await prove(randomUUID())).toBeNull();
    // It is another repository's now, under the same name.
    rmSync(mac.checkout, { recursive: true });
    execFileSync("git", ["init", mac.checkout], { stdio: "ignore" });
    expect(await prove()).toBeNull();
    expect((await mac.operate("chats.attach", fileOf().piece())).ok).toBe(false);
  } finally { await mac.close(); }
});

it("goes on with a file while the agent commits and switches branches, and puts none through a link", async () => {
  const mac = await macWithFiles();
  try {
    const picture = fileOf();
    expect(await mac.operate("chats.attach", picture.piece(0, 10))).toMatchObject({ ok: true });
    mac.git("switch", "-c", "feature");
    mac.git("commit", "-am", "work");
    expect(await mac.operate("chats.attach", picture.piece(10))).toMatchObject({ ok: true, result: { state: "attached" } });
    const outside = join(root, "outside");
    mkdirSync(outside);
    rmSync(join(mac.checkout, ".context"), { recursive: true });
    symlinkSync(outside, join(mac.checkout, ".context"));
    expect((await mac.operate("chats.attach", fileOf().piece())).ok).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  } finally { await mac.close(); }
});
