import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspace-contract";
import { cloudScopedId, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import multiOrganizationFixture from "../../../../../../scripts/__tests__/fixtures/organization-list.json";
import type { Me, OrganizationSummary } from "../../features/team/control-plane";

const io = vi.hoisted(() => ({ backend: "https://api.example.test", me: vi.fn(), remember: vi.fn(), reconcile: vi.fn(), prune: vi.fn() }));
vi.mock("../../features/team/control-plane", async original => ({
  ...await original<typeof import("../../features/team/control-plane")>(), get CONTROL_PLANE_URL() { return io.backend; }, controlPlane: { me: io.me },
}));
vi.mock("../../features/team/team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../features/team/organization-membership-history", async original => ({
  ...await original<typeof import("../../features/team/organization-membership-history")>(),
  rememberPersonalOrganizationOwnership: io.remember,
  reconcileOrganizationWorkspaceOwnership: io.reconcile,
}));
vi.mock("../../features/settings/settings-scope", async original => ({
  ...await original<typeof import("../../features/settings/settings-scope")>(), pruneScopedSettingsSelections: io.prune,
}));

const user = { sub: "account-a", email: "a@example.test", name: null, provider: "workos" as const, sessionId: "sign-in-a" };
const organizations = multiOrganizationFixture as OrganizationSummary[];
const target = { organizationId: organizations[18]!.id, workspaceId: "99999999-1111-4111-8111-111111111111" };
const folder = cloudWorkspaceKey(target), id = cloudScopedId(target, "chat");
const me: Me = { user: { id: user.sub, email: user.email, displayName: null, staffRole: null }, organizations, teams: organizations };
const doc: CloudWorkspaceDocument = {
  id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId, createdBy: target.organizationId,
  name: "Saved workspace", placement: "cloud", status: "stopped", version: 1, error: null, deletedAt: null,
  createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z",
  capabilities: { canWrite: true, canStart: true, canManage: true, startUnavailableReason: null },
  repository: { forge: "github.com", owner: "example", name: "fixture", revision: "main" },
  generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "stopped", lastObservedAt: null },
};
let storage: Map<string, string>;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  io.backend = "https://api.example.test";
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
  });
  vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, localStorage });
});
afterEach(() => vi.unstubAllGlobals());

async function modules() {
  const [identity, team, catalog, selection, workspace, cache, account, boot, sidebar] = await Promise.all([
    import("../account-presentation"), import("../../features/team/team-store"), import("../cloud-workspace-catalog"),
    import("../../features/team/active-team"), import("../store"), import("../cloud-chat-cache"),
    import("../../platform/account-presentation-cache"), import("../chat-boot-cache"),
    import("../../shell/sidebar-resource-summary-eligibility"),
  ]);
  return { identity, team, catalog, selection, workspace, cache, account, boot, sidebar };
}

async function seed() {
  const m = await modules();
  m.identity.installAccountPresentationIdentity(user);
  m.team.acceptOrganizationSnapshot(me);
  m.selection.setActiveOrganizationSelection(target.organizationId, false);
  m.catalog.acceptCloudWorkspaceDocument(doc);
  const local = m.boot.sanitizeCachedChat({ id: "local", folder: "/local" })!;
  const cloud = m.boot.sanitizeCachedChat({ id, folder, title: "Saved chat" })!;
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "MERGE_CHATS", chats: [local, cloud] });
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: folder, chatId: id });
  m.cache.persistWorkspaceChatCache("chats-v1", [local, cloud]);
  storage.set("zeros:ui-state:v1", JSON.stringify({ activePage: "workspace", activeChatId: id, lastWorkspaceFolder: folder, activeChatByFolder: { [folder]: id } }));
  const tabs = await import("../../shell/workbench/tab-model");
  tabs.saveScopes({ [folder]: tabs.defaultScopeFor(folder) });
  return m;
}

it("restores org, catalog, chat and panels before a live session, without membership authority or ownership side effects", async () => {
  await seed();
  vi.resetModules(); vi.clearAllMocks();
  const m = await modules();
  const panels = m.workspace.useWorkspaceStore.getState().workbenchByScope[folder];
  m.identity.installAccountPresentationIdentity(user);
  expect(m.team.getTeamStoreState().me).toBeNull();
  expect(m.team.getTeamStoreState().presentation?.organizations).toEqual(organizations);
  expect(m.selection.getActiveTeamId()).toBe(target.organizationId);
  expect(m.team.getActiveOrganizationIdSnapshot()).toBe(target.organizationId);
  expect(m.team.getActiveOrganizationSnapshot()?.id).toBe(target.organizationId);
  expect(m.catalog.getCloudProjects()[0]?.repoRoot).toBe(folder);
  expect(m.catalog.getCloudWorkspaceRows()[0]).toMatchObject({ id: folder, setupState: "passed" });
  expect(m.catalog.cloudWorkspaceCatalogConfirmed()).toBe(false);
  expect(m.workspace.selectActiveFolder(m.workspace.useWorkspaceStore.getState())).toBe(folder);
  expect(m.workspace.useWorkspaceStore.getState()).toMatchObject({ activePage: "workspace", activeChatId: id, pendingWorkspaceValidationFolder: folder });
  expect(m.workspace.useWorkspaceStore.getState().chats.map(chat => chat.id)).toEqual(["local", id]);
  expect(m.workspace.useWorkspaceStore.getState().workbenchByScope[folder]).toBe(panels);
  expect(io.remember).not.toHaveBeenCalled(); expect(io.reconcile).not.toHaveBeenCalled(); expect(io.prune).not.toHaveBeenCalled();
  expect(io.me).not.toHaveBeenCalled();
});

it.each(["sign-out", "account", "backend"])("purges account presentation on %s while preserving Local rows", async boundary => {
  let m = await seed();
  m.sidebar.writeSidebarResourceSummaryHint({
    accountId: user.sub,
    backendOrigin: "https://api.example.test",
  }, true);
  if (boundary === "backend") { io.backend = "https://other.example.test"; vi.resetModules(); m = await modules(); }
  m.identity.installAccountPresentationIdentity(boundary === "sign-out" ? null : boundary === "account" ? { ...user, sub: "account-b" } : user);
  expect(m.sidebar.readSidebarResourceSummaryHint()).toBe(false);
  expect(storage.get("zeros:sidebar-resource-summary:v1")).toBeUndefined();
  expect(m.team.getTeamStoreState().presentation).toBeNull();
  expect(m.team.getTeamStoreState().me).toBeNull();
  expect(m.selection.getActiveTeamId()).toBeNull();
  expect(m.catalog.getCloudWorkspaceRows()).toEqual([]);
  expect(m.workspace.useWorkspaceStore.getState().chats.map(chat => chat.id)).toEqual(["local"]);
  expect(m.workspace.selectActiveFolder(m.workspace.useWorkspaceStore.getState())).toBeNull();
  expect(storage.has("zeros-cloud-chats:v2")).toBe(false);
  expect(storage.has("zeros-cloud-catalog:v1")).toBe(false);
  expect(storage.has("zeros-organizations:v1")).toBe(false);
});

it("fences a held membership read and chat write across account A → B → A", async () => {
  const m = await seed();
  let finish!: (value: Me) => void;
  io.me.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = m.team.refreshTeams();
  const generation = m.account.accountPresentationGeneration();
  const oldChats = m.workspace.useWorkspaceStore.getState().chats;
  m.identity.installAccountPresentationIdentity({ ...user, sub: "account-b" });
  m.identity.installAccountPresentationIdentity(user);
  finish({ ...me, user: { ...me.user, staffRole: "developer" } }); await pending;
  m.cache.persistWorkspaceChatCache("chats-v1", oldChats, generation);
  expect(m.team.getTeamStoreState().me).toBeNull();
  expect(m.team.getTeamStoreState().presentation).toBeNull();
  expect(m.sidebar.readSidebarResourceSummaryHint()).toBe(false);
  expect(m.cache.loadCloudChatCache()).toEqual([]);
  expect(io.reconcile).not.toHaveBeenCalled();
});

it("does not clear restored metadata when the same stored identity is read again", async () => {
  const m = await seed();
  const rows = m.catalog.getCloudWorkspaceRows(), chats = m.workspace.useWorkspaceStore.getState().chats;
  m.identity.installAccountPresentationIdentity({ ...user });
  expect(m.catalog.getCloudWorkspaceRows()).toBe(rows);
  expect(m.workspace.useWorkspaceStore.getState().chats).toBe(chats);
});

it("persists only developer sidebar display eligibility and clears it on revocation or sign-out", async () => {
  const m = await modules();
  m.identity.installAccountPresentationIdentity(user);
  const developer = { ...me, user: { ...me.user, staffRole: "developer" as const } };
  m.team.acceptOrganizationSnapshot(developer);
  expect(m.sidebar.readSidebarResourceSummaryHint()).toBe(true);

  m.team.acceptOrganizationSnapshot(me);
  expect(m.sidebar.readSidebarResourceSummaryHint()).toBe(false);
  expect(m.identity.installAccountPresentationIdentity(null)).toBeUndefined();
  expect(m.sidebar.readSidebarResourceSummaryHint()).toBe(false);
});

it("starts the boot transcript disk read during identity installation before asking for a live session", async () => {
  await seed();
  vi.resetModules(); vi.clearAllMocks();
  const m = await modules();
  const { cloudTranscriptCache } = await import("../local-transcript-cache");
  const read = vi.spyOn(cloudTranscriptCache, "read").mockImplementation(() => new Promise(() => {}));
  m.identity.installAccountPresentationIdentity(user);
  expect(read).toHaveBeenCalledWith(id);
  expect(io.me).not.toHaveBeenCalled();
  expect(m.workspace.useWorkspaceStore.getState().activeChatId).toBe(id);
});

it("retires cloud transcripts with account presentation while preserving Local transcripts", async () => {
  const m = await seed();
  const { cloudTranscriptCache, localTranscriptCache } = await import("../local-transcript-cache");
  cloudTranscriptCache.bindOwner(m.account.getAccountPresentationOwner(), false);
  const messages = [{ id: "answer", kind: "text" as const, role: "agent" as const, text: "Saved answer", createdAt: 1 }];
  cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null });
  localTranscriptCache.remember("local", "/local", { messages, leadingPrompt: null });
  m.identity.installAccountPresentationIdentity(null);
  expect(cloudTranscriptCache.peek(id)).toBeNull();
  expect(localTranscriptCache.peek("local")?.messages).toBe(messages);
});

it.each(["chat", "workspace", "chat snapshot"])("prunes the exact cloud transcript on confirmed %s deletion", async boundary => {
  const m = await seed();
  const { cloudTranscriptCache } = await import("../local-transcript-cache");
  cloudTranscriptCache.bindOwner(m.account.getAccountPresentationOwner(), false);
  const other = { ...target, organizationId: organizations[1]!.id };
  const otherId = cloudScopedId(other, "chat");
  const messages = [{ id: "answer", kind: "text" as const, role: "agent" as const, text: "Saved answer", createdAt: 1 }];
  cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null });
  cloudTranscriptCache.remember(otherId, cloudWorkspaceKey(other), { messages, leadingPrompt: null });
  if (boundary === "workspace") m.catalog.acceptCloudWorkspaceDocument({ ...doc, version: 2, status: "deleted", deletedAt: "2026-10-23T00:00:00Z" });
  else if (boundary === "chat") m.workspace.useWorkspaceStore.getState().dispatch({ type: "DELETE_CHAT", id });
  else m.workspace.useWorkspaceStore.getState().dispatch({ type: "HYDRATE_CHATS", chats: [], activeChatId: null, confirmedCloudWorkspaces: [folder], confirmedLocalChats: false });
  expect(cloudTranscriptCache.peek(id)).toBeNull();
  expect(cloudTranscriptCache.peek(otherId)?.messages).toBe(messages);
});

it("prunes only the deleted workspace's durable chat metadata even with identical native IDs", async () => {
  const m = await seed();
  const other = { organizationId: organizations[1]!.id, workspaceId: target.workspaceId };
  const otherChat = m.boot.sanitizeCachedChat({ id: cloudScopedId(other, "chat"), folder: cloudWorkspaceKey(other) })!;
  m.catalog.acceptCloudWorkspaceDocument({ ...doc, organizationId: other.organizationId, teamId: other.organizationId });
  m.cache.persistWorkspaceChatCache("chats-v1", [...m.workspace.useWorkspaceStore.getState().chats, otherChat]);
  m.catalog.acceptCloudWorkspaceDocument({ ...doc, version: 2, status: "deleted", deletedAt: "2026-10-23T00:00:00Z" });
  expect(m.cache.loadCloudChatCache().map(chat => chat.id)).toEqual([otherChat.id]);
  const { loadCloudCatalogPresentation } = await import("../cloud-catalog-cache");
  expect(loadCloudCatalogPresentation(m.account.getAccountPresentationOwner()!).map(row => row.organizationId)).toEqual([other.organizationId]);
});

it.each(["live", "reload"])("retires a cloud repository route on account replacement after %s", async phase => {
  let m = await seed();
  const project = m.catalog.getCloudProjects()[0]!;
  const dispatch = m.workspace.useWorkspaceStore.getState().dispatch;
  dispatch({ type: "SET_REPO_PAGE_VIEW", projectId: "local-project", view: "environment" });
  dispatch({ type: "OPEN_REPO_PAGE", projectId: project.id, view: "environment", workspaceListFilter: `repo:${project.id}` });
  if (phase === "reload") {
    // No previous workspace identity remains to incidentally prune the repo page.
    storage.set("zeros:ui-state:v1", JSON.stringify({ activePage: "repo", lastHomePage: "repo", activeRepoId: project.id,
      workspaceListFilter: `repo:${project.id}`, repoPageViewByProject: { [project.id]: "environment", "local-project": "environment" } }));
    vi.resetModules(); m = await modules();
  }
  m.identity.installAccountPresentationIdentity({ ...user, sub: "account-b" });
  expect(m.workspace.useWorkspaceStore.getState()).toMatchObject({ activePage: "dashboard", lastHomePage: "dashboard", activeRepoId: null,
    workspaceListFilter: "grouped", repoPageViewByProject: { "local-project": "environment" } });
  expect(m.workspace.useWorkspaceStore.getState().repoPageViewByProject[project.id]).toBeUndefined();
});

it("keeps the visible Local repository when retiring a remembered cloud workspace", async () => {
  const m = await seed();
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "OPEN_REPO_PAGE", projectId: "local-project", view: "environment" });
  m.identity.installAccountPresentationIdentity({ ...user, sub: "account-b" });
  expect(m.workspace.useWorkspaceStore.getState()).toMatchObject({ activePage: "repo", activeRepoId: "local-project", lastHomePage: "repo" });
});

it.each(["cloud-repository", "cloud-project"])("retires a %s group's page and Create selections with the account", async kind => {
  const m = await seed();
  const projectId = kind === "cloud-project" ? `cloud-project:${target.organizationId}:project:77777777-7777-4777-8777-777777777777`
    : `cloud-repository:${target.organizationId}:github.com:example/fixture`;
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "OPEN_REPO_PAGE", projectId, view: "environment" });
  m.identity.installAccountPresentationIdentity({ ...user, sub: "account-b" });
  const state = m.workspace.useWorkspaceStore.getState();
  expect(state.activeRepoId).not.toBe(projectId);
  expect(state.repoPageViewByProject).not.toHaveProperty(projectId);
});

it.each(["corrupt", "oversized", "foreign-owner", "duplicate"])("rejects %s membership and catalog cache envelopes", async problem => {
  const m = await seed();
  const owner = m.account.getAccountPresentationOwner()!;
  const envelope = (value: unknown) => problem === "corrupt" ? "{invalid" : problem === "oversized" ? " ".repeat(2 * 1024 * 1024)
    : JSON.stringify({ version: 1, owner: problem === "foreign-owner" ? "another-account" : owner, value });
  storage.set("zeros-organizations:v1", envelope({ organizations: [organizations[0], organizations[0]], activeId: null }));
  storage.set("zeros-cloud-catalog:v1", envelope([doc, doc]));
  const membership = await import("../../features/team/organization-presentation-cache");
  const catalog = await import("../cloud-catalog-cache");
  expect(membership.loadOrganizationPresentation(owner)).toBeNull();
  expect(catalog.loadCloudCatalogPresentation(owner)).toEqual([]);
});

it("persists the complete membership list without inline logos exhausting its byte budget", async () => {
  const m = await seed();
  const { persistOrganizationPresentation, loadOrganizationPresentation } = await import("../../features/team/organization-presentation-cache");
  const owner = m.account.getAccountPresentationOwner()!;
  const logo = `data:image/png;base64,${"A".repeat(60 * 1024)}`;
  persistOrganizationPresentation(owner, organizations.map(org => ({ ...org, logo })), target.organizationId);
  expect(loadOrganizationPresentation(owner)).toEqual({ organizations, activeId: target.organizationId });
});

it("bounds the catalog while retaining an older selected workspace and permits other cache writes after quota failure", async () => {
  const m = await seed();
  const { persistCloudCatalogPresentation, loadCloudCatalogPresentation } = await import("../cloud-catalog-cache");
  const owner = m.account.getAccountPresentationOwner()!;
  const recent = Array.from({ length: 600 }, (_, index) => ({ ...doc,
    id: `${String(index + 1).padStart(8, "0")}-3333-4333-8333-333333333333`, updatedAt: "2026-10-23T00:00:00Z" }));
  persistCloudCatalogPresentation(owner, [doc, ...recent], folder);
  const snapshot = loadCloudCatalogPresentation(owner);
  expect(snapshot).toHaveLength(512);
  expect(snapshot.some(row => row.id === doc.id)).toBe(true);
  const write = localStorage.setItem;
  localStorage.setItem = (key, value) => {
    if (key === "zeros-cloud-catalog:v1") throw new Error("Quota exceeded");
    write(key, value);
  };
  expect(() => persistCloudCatalogPresentation(owner, [doc], folder)).not.toThrow();
  m.selection.setActiveOrganizationSelection(organizations[1]!.id, false);
  const { loadOrganizationPresentation } = await import("../../features/team/organization-presentation-cache");
  expect(loadOrganizationPresentation(owner)?.activeId).toBe(organizations[1]!.id);
});

it("does not resurrect an older catalog snapshot when its replacement exceeds the byte bound", async () => {
  const m = await seed();
  const { persistCloudCatalogPresentation, loadCloudCatalogPresentation } = await import("../cloud-catalog-cache");
  const owner = m.account.getAccountPresentationOwner()!;
  expect(loadCloudCatalogPresentation(owner)).toEqual([doc]);
  const replacement = { ...doc, id: "99999999-2222-4222-8222-222222222222",
    error: { code: "large", message: "x".repeat(2 * 1024 * 1024) } };
  persistCloudCatalogPresentation(owner, [replacement], null);
  expect(loadCloudCatalogPresentation(owner).some(row => row.id === doc.id)).toBe(false);
});


it("rebinds a replacement sign-in for the same account before the same-owner fast path", async () => {
  const m = await seed();
  const { cloudTranscriptCache, localTranscriptCache } = await import("../local-transcript-cache");
  const { nativeCloudChatCache } = await import("../../platform/cloud-chat-cache");
  const { useSessionsStore, BLANK } = await import("../../features/agent/sessions-store");
  const messages = [{ id: "saved", kind: "text" as const, role: "agent" as const, text: "Cached", createdAt: 1 }];
  cloudTranscriptCache.remember(id, folder, { messages, leadingPrompt: null });
  localTranscriptCache.remember("local", "/local", { messages, leadingPrompt: null });
  useSessionsStore.getState().setSession(id, { ...BLANK, cwd: folder, transcriptState: "loading", messages, transcriptPresentation: { source: "cache" } });
  const epoch = nativeCloudChatCache.epoch;
  m.identity.installAccountPresentationIdentity({ ...user });
  expect(nativeCloudChatCache.epoch).toBe(epoch);
  expect(cloudTranscriptCache.peek(id)?.messages).toBe(messages);
  m.identity.installAccountPresentationIdentity({ ...user, sessionId: "replacement-sign-in" });
  expect(nativeCloudChatCache.owner).toBe(m.account.getAccountPresentationOwner());
  expect(nativeCloudChatCache.epoch).toBeGreaterThan(epoch);
  expect(cloudTranscriptCache.peek(id)).toBeNull();
  expect(useSessionsStore.getState().sessions[id]).toBeUndefined();
  expect(localTranscriptCache.peek("local")?.messages).toBe(messages);
});

it("protects the active cloud chat and releases it when switching to Local", async () => {
  const m = await modules();
  const { nativeCloudChatCache } = await import("../../platform/cloud-chat-cache");
  const protect = vi.spyOn(nativeCloudChatCache, "protect").mockResolvedValue();
  m.identity.installAccountPresentationIdentity(user);
  expect(protect).not.toHaveBeenCalled();
  await seed();
  expect(protect).toHaveBeenLastCalledWith({ ...target, chatId: "chat" });
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: "/local", repoRoot: "/local", chatId: "local" });
  expect(protect).toHaveBeenLastCalledWith(null);
});

it("does not let a malformed cloud chat id interrupt active-chat publication", async () => {
  const m = await seed();
  const { nativeCloudChatCache } = await import("../../platform/cloud-chat-cache");
  const protect = vi.spyOn(nativeCloudChatCache, "protect").mockResolvedValue();
  const current = m.workspace.useWorkspaceStore.getState().chats.find(chat => chat.id === id)!;
  const malformed = `cloud:${target.organizationId}:${target.workspaceId}:%`;
  expect(() => m.workspace.useWorkspaceStore.setState({ chats: [{ ...current, id: malformed }], activeChatId: malformed })).not.toThrow();
  expect(protect).toHaveBeenLastCalledWith(null);
});

it("drops only the denied cached chat on confirmed native access loss", async () => {
  const m = await seed();
  const { nativeCloudChatCache } = await import("../../platform/cloud-chat-cache");
  const { cloudTranscriptCache, localTranscriptCache } = await import("../local-transcript-cache");
  const { useSessionsStore, BLANK } = await import("../../features/agent/sessions-store");
  const otherId = cloudScopedId(target, "other");
  const messages = [{ id: "saved", kind: "text" as const, role: "agent" as const, text: "Cached", createdAt: 1 }];
  for (const chatId of [id, otherId]) {
    cloudTranscriptCache.remember(chatId, folder, { messages, leadingPrompt: null });
    useSessionsStore.getState().setSession(chatId, { ...BLANK, cwd: folder, messages, transcriptState: "loading", transcriptPresentation: { source: "cache" } });
  }
  localTranscriptCache.remember("local", "/local", { messages, leadingPrompt: null });
  window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: vi.fn(async (_command, input) => {
    if (input?.op === "bind") return { ok: true, result: { lease: "33333333-3333-4333-8333-333333333333" } };
    if (input?.op === "refresh") return { ok: false, reason: "access_lost", scope: "chat" };
    return { ok: true, result: input?.op === "list" ? { items: [], nextAfter: null } : null };
  }) as NonNullable<Window["__ZEROS_NATIVE__"]>["invoke"] };
  await expect(nativeCloudChatCache.refresh({ ...target, chatId: "chat" })).rejects.toMatchObject({ reason: "access_lost" });
  expect(cloudTranscriptCache.peek(id)).toBeNull();
  expect(cloudTranscriptCache.peek(otherId)?.messages).toBe(messages);
  expect(useSessionsStore.getState().sessions[id]?.messages ?? []).toEqual([]);
  expect(useSessionsStore.getState().sessions[otherId]?.messages).toBe(messages);
  expect(localTranscriptCache.peek("local")?.messages).toBe(messages);
  expect(m.workspace.useWorkspaceStore.getState().chats.some(chat => chat.id === "local")).toBe(true);
});

it("invalidates file list identity only for the workspace whose access changed", async () => {
  const m = await seed();
  const { cloudFileListAccess } = await import("../cloud-file-list-presentation");
  const { reportWorkspaceAccessEnded, clearWorkspaceAccessEnded, registerAccessAccountScope } = await import("../../platform/team-sharing-registry");
  const other = { ...target, workspaceId: "99999999-2222-4222-8222-222222222222" };
  const otherFolder = cloudWorkspaceKey(other);
  m.catalog.acceptCloudWorkspaceDocument({ ...doc, id: other.workspaceId });
  registerAccessAccountScope(() => "test-session");
  const initial = cloudFileListAccess(folder)?.key;
  const unaffected = cloudFileListAccess(otherFolder)?.key;
  expect(initial).toBeDefined();
  expect(unaffected).toBeDefined();
  reportWorkspaceAccessEnded(target);
  expect(cloudFileListAccess(folder)).toBeNull();
  clearWorkspaceAccessEnded(target);
  expect(cloudFileListAccess(folder)?.key).not.toBe(initial);
  expect(cloudFileListAccess(otherFolder)?.key).toBe(unaffected);
});

it("a relaunch exposes cached chats and files for the restored workspace before Boat attaches", async () => {
  const m = await seed();
  // A chat of a workspace that is no longer in this account's catalog (it left while the app was closed).
  const gone = { ...target, workspaceId: "99999999-2222-4222-8222-222222222222" };
  const goneChat = m.boot.sanitizeCachedChat({ id: cloudScopedId(gone, "old"), folder: cloudWorkspaceKey(gone), title: "Gone" })!;
  const kept = m.workspace.useWorkspaceStore.getState().chats;
  m.cache.persistWorkspaceChatCache("chats-v1", [...kept, goneChat]);
  const initialBridge = await import("../../platform/bridge/active-bridge");
  const initialFiles = await import("../../shell/workspace-files-cache");
  const read = vi.fn().mockResolvedValue({ type: "WORKSPACE_RESPONSE", result: { files: ["saved.ts"] } });
  initialBridge.setActiveBridge({ requestConnected: read } as unknown as Parameters<typeof initialBridge.setActiveBridge>[0]);
  m.catalog.acceptCloudWorkspaceDocument({ ...doc, status: "ready", version: 2 });
  await expect(initialFiles.loadWorkspaceFiles(folder)).resolves.toEqual(["saved.ts"]);
  m.catalog.acceptCloudWorkspaceDocument({ ...doc, status: "stopped", version: 3 });
  initialBridge.setActiveBridge(null);
  vi.resetModules(); vi.clearAllMocks();
  const next = await modules();
  const { setActiveBridge } = await import("../../platform/bridge/active-bridge");
  const request = vi.fn(), requestConnected = vi.fn();
  setActiveBridge({ request, requestConnected } as unknown as Parameters<typeof setActiveBridge>[0]);
  const { loadWorkspaceFiles, peekWorkspaceFiles } = await import("../../shell/workspace-files-cache");
  next.identity.installAccountPresentationIdentity(user);
  expect(next.workspace.useWorkspaceStore.getState().chats.map(chat => chat.id)).toEqual(["local", id]);
  expect(peekWorkspaceFiles(folder)).toEqual(["saved.ts"]);
  await expect(loadWorkspaceFiles(folder)).resolves.toEqual(["saved.ts"]);
  expect(io.me).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(requestConnected).not.toHaveBeenCalled();

  next.catalog.acceptCloudWorkspaceDocument({ ...doc, status: "ready", version: 4 });
  requestConnected.mockRejectedValueOnce(new Error("Cloud workspace is disconnected"));
  await expect(loadWorkspaceFiles(folder)).resolves.toEqual(["saved.ts"]);
  requestConnected.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { files: ["fresh.ts"] } });
  await expect(loadWorkspaceFiles(folder)).resolves.toEqual(["fresh.ts"]);
  expect(requestConnected).toHaveBeenCalledWith(expect.objectContaining({ op: "file.tree", params: expect.objectContaining({ workspaceId: folder }) }), 10_000);
  expect(request).not.toHaveBeenCalled();
  next.catalog.acceptCloudWorkspaceDocument({
    ...doc, status: "archived", version: 5,
  });
  requestConnected.mockClear();
  await expect(loadWorkspaceFiles(folder)).resolves.toEqual(["fresh.ts"]);
  expect(requestConnected).not.toHaveBeenCalled();
  next.catalog.acceptCloudWorkspaceDocument({
    ...doc, status: "ready", version: 6, capabilities: { ...doc.capabilities, canWrite: false },
  });
  expect(peekWorkspaceFiles(folder)).toBeNull();
  next.catalog.acceptCloudWorkspaceDocument({ ...doc, status: "ready", version: 7 });
  expect(peekWorkspaceFiles(folder)).toBeNull();
  requestConnected.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", result: { files: ["fresh.ts"] } });
  await expect(loadWorkspaceFiles(folder)).resolves.toEqual(["fresh.ts"]);
  next.catalog.acceptCloudWorkspaceDocument({ ...doc, status: "deleted", version: 8 });
  expect(peekWorkspaceFiles(folder)).toBeNull();
  await expect(loadWorkspaceFiles(folder)).rejects.toThrow("access changed");
  expect(localStorage.getItem("zeros-cloud-file-lists:v1")).not.toContain("fresh.ts");
  setActiveBridge(null);
});

it("signs in as A, signs out, signs in as B without restart, and shows B nothing of A's", async () => {
  const m = await seed();
  const [dashboard, readyCopy] = await Promise.all([
    import("../../features/dashboard/preferences"), import("../../features/settings/ready-copy-section"),
  ]);
  const project = "77777777-1111-4111-8111-111111111111";
  const draft = (text: string) => ({ text, attachments: [] });
  const store = () => m.workspace.useWorkspaceStore.getState();
  // A's per-person view of the shared organization, server state only A may
  // see, and A's unsent words in A's cloud chat — beside a Local chat draft.
  dashboard.saveDashboardBy(target.organizationId, "none");
  readyCopy.readyCopyCache.setData(readyCopy.readyCopyKey(target.organizationId, project), { status: "ready" } as never);
  store().dispatch({ type: "SET_CHAT_DRAFT", chatId: id, draft: draft("A's cloud secret") });
  store().dispatch({ type: "SET_EDIT_DRAFT", chatId: id, messageId: "m1", stash: { ...draft("A's edit"), newAttachments: [], keptOriginals: [] } });
  store().dispatch({ type: "SET_CHAT_DRAFT", chatId: "local", draft: draft("Device Local draft") });

  m.identity.installAccountPresentationIdentity(null);
  m.identity.installAccountPresentationIdentity({ ...user, sub: "account-b", email: "b@example.test", sessionId: "sign-in-b" });
  m.team.acceptOrganizationSnapshot({ ...me, user: { ...me.user, id: "account-b", email: "b@example.test" } });

  expect(dashboard.readDashboardBy(target.organizationId)).toBe("anyone");
  expect([...storage.keys()].some(key => key.startsWith("zeros:dashboard-by:v1:"))).toBe(false);
  expect(readyCopy.readyCopyCache.getSnapshot(readyCopy.readyCopyKey(target.organizationId, project)).data).toBeUndefined();
  expect(Object.keys(store().chatComposerDrafts)).toEqual(["local"]);
  expect(Object.keys(store().editComposerDrafts)).toEqual([]);
  expect(store().chats.map(chat => chat.id)).toEqual(["local"]);
});

it("keeps the open places of other computers when the same account signs in again, and forgets them when it signs out", async () => {
  const m = await seed(), places = await import("../remote-workspace-catalog"), key = "remote://aaaaaaaa-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  places.publishRemoteProject(key, "web");
  m.workspace.useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: key, repoRoot: key, chatId: null });
  const kept = () => [places.openRemoteWorkspaceKeys(), storage.get("zeros:remote-places:v1")?.includes(key) ?? false, m.workspace.useWorkspaceStore.getState().lastWorkspaceFolder === key];
  expect(kept()).toEqual([[key], true, true]);
  m.identity.installAccountPresentationIdentity({ ...user, sessionId: "sign-in-b" });
  expect(kept()).toEqual([[key], true, true]);
  m.identity.installAccountPresentationIdentity(null);
  expect(kept()).toEqual([[], false, false]);
});
