// @vitest-environment jsdom
// The model chosen on Create belongs to the unsent workspace: it stays with it until it is created.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
type Row = { id: string; owner: string; name: string; defaultBranch: string };
const s = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  agents: [] as Array<Record<string, unknown>> | null,
  cloudAgents: null as Array<Record<string, unknown>> | null,
  repositories: null as Row[] | null,
  project: null as null | { id: string; name: string; repositories: { repository: string }[] },
  /** The cloud's list of projects, where it has one: Create opens the chosen one of them. */
  projects: null as null | { id: string; name: string; repositories: { repository: string }[] }[],
  added: null as null | { id: string; name: string; repoRoot: string; repoSlug: string },
  localMenu: null as null | { onSelect(id: string): void; onOpenProject(): void },
  openProject: vi.fn(),
  menu: null as null | { onSelect(id: string): void; onNewProject?(): void },
  created: null as null | ((project: object) => void),
  chosen: null as string | null,
  cloudFailed: false,
  noCloud: false,
  retryCloud: vi.fn(),
  loadAgents: vi.fn(async () => []),
  picker: null as never as { agents: object[] | null; agentsFailed?: boolean; onOpen?(): void; value: { agentId: string; model: string | null } | null; effort: string; speed: string; onChange(next: object): void; onConfigure(next: object): void },
  unread: false,
  /** The last read of the list failed, or it is an older copy. */
  stale: false,
  organization: "11111111-1111-4111-8111-111111111111",
  mode: null as string | null,
  dispatch: vi.fn(),
  createCloud: vi.fn(),
  createLocal: vi.fn((_input: object) => publishLocalWorkspace()),
  /** Resolves once this Mac has a place for the new workspace. */
  prepared: undefined as Promise<void> | undefined,
  machines: [] as object[],
}));
vi.mock("../agent-model-picker", () => ({ AgentModelPicker: (props: typeof s.picker) => { s.picker = props; return null; } }));
vi.mock("../local-project-picker", () => ({ LocalProjectPicker: (props: NonNullable<typeof s.localMenu>) => { s.localMenu = props; return null; } }));
vi.mock("../cloud-project-picker", async original => ({ ...(await original<object>()), CloudProjectPicker: (props: NonNullable<typeof s.menu>) => { s.menu = props; return null; } }));
vi.mock("../cloud-computer-repository-picker", () => ({ CloudComputerRepositoryPicker: (props: NonNullable<typeof s.menu>) => { s.menu = props; return null; } }));
vi.mock("../../../features/settings/cloud-project-page", () => ({ AddRepositoriesDialog: () => null, NewProjectDialog: ({ onCreated }: { onCreated: NonNullable<typeof s.created> }) => { s.created = onCreated; return null; } }));
vi.mock("../../../features/agent/composer-pills", async original => ({ ...(await original<object>()),
  PermissionToggle: ({ currentModeId }: { currentModeId: string | null }) => { s.mode = currentModeId; return null; } }));
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => (s.settings.has(key) ? s.settings.get(key) : fallback),
  setSetting: (key: string, value: unknown) => s.settings.set(key, value),
}));
vi.mock("../../../config/release-channel", async original => ({ ...(await original<object>()), isFeatureEnabled: () => true }));
vi.mock("../../../features/remote-hosts/remote-workspaces-sync", () => ({ useRemoteMachines: () => s.machines, remoteMachines: () => s.machines }));
vi.mock("../../../features/remote-hosts/remote-create-here", async original => ({ ...(await original<object>()), pickForCreate: () => {}, machineOwner: () => "11111111-1111-4111-8111-111111111111" }));
vi.mock("../create-computer-page", () => ({ CreateComputerPage: () => createElement("main", { "data-remote": "" }) }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...(await original<object>()), useMyUserId: () => "me" }));
vi.mock("../../../state/cloud-workspace-create", () => ({ createCloudWorkspaceWithPending: (...args: unknown[]) => s.createCloud(...args) }));
vi.mock("../cloud-create-outcome", async original => ({ ...(await original<object>()), watchCloudCreateOutcome: () => {} }));
vi.mock("../../../platform/git", async original => ({ ...(await original<object>()),
  workspacePrepareCreate: async () => (await s.prepared, prepared), workspaceCreate: s.createLocal }));
vi.mock("../../../state/use-organization-projects", () => {
  const projects = ["one", "two", "three"].map(id => ({ id, name: id, repoRoot: `/code/${id}`, repoSlug: id }));
  return { useOrganizationProjects: () => ({ projects: s.added ? [...projects, s.added] : projects }) };
});
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false, CloudWorkspacePausedNotice: () => null }));
vi.mock("../../../features/team/team-store", async original => {
  const organization = { id: "11111111-1111-4111-8111-111111111111", name: "Acme", isPersonal: false, workspaceCapabilities: { local: false, cloud: true } };
  return { ...(await original<object>()), getActiveOrganizationIdSnapshot: () => organization.id, getActiveCloudOrganizationIdSnapshot: () => organization.id,
    getActiveOrganizationSnapshot: () => organization, useActiveOrganization: () => organization };
});
vi.mock("../../../state/store", async original => ({ ...(await original<object>()), useWorkspaceDispatch: () => s.dispatch, useChats: () => [], useActiveChatId: () => null }));
vi.mock("../../../features/agent/agents-cache", async original => ({ ...(await original<object>()), useAgentsSnapshot: () => s.agents, loadAgents: s.loadAgents }));
vi.mock("../cloud-create-agents", async original => ({ ...(await original<object>()), useCloudCreateAgents: () => ({ agents: s.cloudAgents, failed: s.cloudFailed, retry: s.retryCloud }) }));
vi.mock("../../../features/agent/sessions-hooks", () => ({ useAgentSessions: () => ({ listAgents: vi.fn() }) }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "disconnected" }));
vi.mock("../../../platform/runtime", async original => ({ ...(await original<object>()), useNativeRuntime: () => ({ ready: false, expectedElectron: false }) }));
vi.mock("../create-from-source", () => ({ CreateFromSource: () => null, warmCreateSourceProject: () => {}, LocalCreateTarget: () => null }));
vi.mock("../cloud-computer-source", () => ({ CloudComputerSourcePicker: () => null, computerSourceReadKey: () => "source", computerBranchBase: () => null, warmComputerSources: () => {}, CloudCreateTarget: () => null }));
vi.mock("../cloud-create", () => ({
  useCloudCreate: (_active: boolean, _source: unknown, _preferred: unknown, _intent: unknown, placement?: "local" | "cloud") => {
    const project = s.projects ? s.projects.find(({ id }) => id === s.chosen) ?? s.projects[0]! : s.project;
    const computerMode = placement === "cloud", row = project ? { id: project.repositories[0]!.repository, owner: "acme", name: "web", defaultBranch: "main" } : s.repositories?.find(({ id }) => id === s.chosen) ?? s.repositories?.[0] ?? null;
    const list = s.projects && !s.unread ? { projects: s.projects, limits: {}, canCreateOrganization: true } : undefined, choose = (id: string) => { s.chosen = id; };
    return { reason: null, checking: false, organization: { id: ORG, name: "Acme" }, cloudOrganization: { id: ORG }, computerMode, computerOwner: s.noCloud ? null : JSON.stringify(["member", s.organization]),
      repository: computerMode && row ? { owner: row.owner, repo: row.name } : null, baseBranch: null, computerRepository: computerMode ? row : null, rememberedRepositoryId: null,
      computerRepositories: s.repositories ?? undefined, listRead: !s.unread && !s.stale && s.repositories !== null, selectComputerRepository: choose, selectProject: choose, projects: computerMode ? list ?? null : null, project: computerMode ? project : null, projectBases: {}, restoreProjectBases: () => {},
      githubLevels: { key: "levels", connections: s.unread ? undefined : list ? {} : null, projects: list, refresh: () => {} }, sourceOwner: computerMode && row ? "owner" : null, computerBase: null, defaultBranch: "main",
      refreshComputer: () => {}, recoverComputerError: () => null, isCurrentComputerSource: () => true, warm: () => {}, warmAccess: () => {}, warmRepositoryAccess: () => {},
      computerRequired: false, computerReason: null, canManageComputer: false, warmComputer: () => {} };
  },
}));

const agent = (id: string, change = {}) => ({ id, name: id, version: "1", description: "", installed: true, authenticated: true, ...change });
const web: Row = { id: "acme/web", owner: "acme", name: "web", defaultBranch: "main" };
let container: HTMLDivElement, root: Root | null = null;
const load = async () => ({
  ...(await import("../../../features/team/control-plane")), ...(await import("../dispatcher-modal")), ...(await import("../../../shared/ui/primitives/tooltip")), ...(await import("../../../state/create-composer-drafts")),
  ...(await import("../../../features/agent/model-catalog")), ...(await import("../../../features/agent/new-chat-defaults")), ...(await import("../create-placement")),
});
let app: Awaited<ReturnType<typeof load>>;
const settle = () => act(async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
async function show(project: string | null = "one") {
  root ??= createRoot(container);
  const noop = () => {};
  act(() => root!.render(createElement(app.TooltipProvider, null,
    createElement(app.DispatcherPage, { active: true, initialProjectId: project, onOpenProject: s.openProject, onOpenGithubProject: noop, onQuickStart: noop }))));
  await settle();
}
const leave = () => { act(() => root?.unmount()); root = null; };
/** The app starts again: only what is on the disk is left. */
async function restart() {
  leave();
  app.createComposerDrafts.flush();
  vi.resetModules();
  app = await load();
}
const box = () => container.querySelector<HTMLElement & { editor: Editor }>("[role=textbox]")!;
const text = () => box()?.editor.getText();
const write = (value: string) => act(async () => { box().editor.chain().selectAll().insertContent({ type: "text", text: value }).run(); });
const chosen = () => [s.picker.value?.agentId, s.picker.value?.model];
const star = () => ["claude", app.newChatBornDefaults("claude").model];
const other = (agentId: string) => app.modelsForAgent(agentId, null).find(({ value }) => value !== app.newChatBornDefaults(agentId).model)!.value;
const choose = async (agentId: string, model = other(agentId)) => { await act(async () => s.picker.onChange({ agentId, agentName: agentId, model })); return [agentId, model]; };
const prepared = { workspaceId: "ws", path: "/code/workspaces/ws", branch: "zeros/task", repoSlug: "one" };
// A successful RPC alone leaves the real watcher waiting for the engine's workspace row.
async function publishLocalWorkspace() {
  const { setWorkspaceRowsForTesting } = await import("../../../state/use-projects");
  const { workspaceId: id, ...row } = prepared;
  setWorkspaceRowsForTesting(row.repoSlug, [{
    ...row, id, repoRoot: "/code/one", baseBranch: "main", status: "in-progress", createdAt: 1,
    archivedAt: null, stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
  }]);
  return { ...prepared, status: "in-progress" as const };
}
const pendingCreates = async () => (await import("../../../state/pending-workspaces")).usePendingWorkspacesStore.getState().creates;
const create = async () => { await act(async () => container.querySelector<HTMLButtonElement>("[data-create-submit]")!.click()); await settle(); };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  s.added = null;
  s.settings.clear();
  s.settings.set("create:placement:v1", "local");
  Object.assign(s, { agents: [agent("claude"), agent("codex"), agent("cursor")], cloudAgents: [agent("claude"), agent("codex"), agent("cursor")], repositories: [web], project: null, projects: null, menu: null, created: null, chosen: null, unread: false, stale: false, organization: ORG, cloudFailed: false, noCloud: false, prepared: undefined, machines: [] });
  s.createCloud.mockReset();
  s.createLocal.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  vi.resetModules();
  app = await load();
});
afterEach(() => { leave(); container.remove(); app.createComposerDrafts.dispose(); });

it("keeps the model, effort and speed when the person leaves Create and comes back, with and without a text", async () => {
  await show();
  expect(chosen()).toEqual(star());
  const model = await choose("codex");
  await act(async () => s.picker.onConfigure({ effort: "low", fast: true, speed: "fast" }));
  leave();
  await show();
  expect([chosen(), s.picker.effort, s.picker.speed]).toEqual([model, "low", "fast"]);
  await write("Fix the menu");
  leave();
  await show();
  expect([chosen(), s.picker.effort, s.picker.speed, text()]).toEqual([model, "low", "fast", "Fix the menu"]);
});

it("keeps them after a restart where a text waits, and starts with the star where none does", async () => {
  await show();
  await write("Fix the menu");
  const model = await choose("codex");
  await act(async () => s.picker.onConfigure({ effort: "low", fast: true, speed: "fast" }));
  await restart();
  await show();
  expect([chosen(), s.picker.effort, s.picker.speed, text()]).toEqual([model, "low", "fast", "Fix the menu"]);
  await act(async () => { box().editor.commands.clearContent(true); });
  await restart();
  await show();
  expect(chosen()).toEqual(star());
});

it("starts with the star again once the workspace is created, on this Mac and in the cloud", async () => {
  await show();
  await write("Fix the menu");
  const model = await choose("codex");
  await create();
  expect(s.createLocal).toHaveBeenCalledWith(expect.objectContaining({ agentId: model[0] }));
  expect(await pendingCreates()).toEqual([]);
  leave();
  await show();
  expect([chosen(), text()]).toEqual([star(), ""]);
  leave();
  s.settings.set("create:placement:v1", "cloud");
  s.createCloud.mockResolvedValue({ id: "33333333-3333-4333-8333-333333333333", organizationId: ORG });
  await show(null);
  await choose("codex");
  await create();
  expect(s.createCloud).toHaveBeenCalledOnce();
  leave();
  await show(null);
  expect(chosen()).toEqual(star());
});

it("keeps Create named and reports busy only on the button while waiting", async () => {
  s.settings.set("create:placement:v1", "cloud");
  let fail!: (error: Error) => void;
  s.createCloud.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await show(null);
  const submit = container.querySelector<HTMLButtonElement>("[data-create-submit]")!;
  expect(submit.textContent).toBe("Create");
  expect(submit.hasAttribute("aria-busy")).toBe(false);
  await create();
  expect(submit.disabled).toBe(true);
  expect(submit.getAttribute("aria-label")).toBe("Create");
  expect(submit.getAttribute("aria-busy")).toBe("true");
  expect(submit.querySelector("[data-zeros-loader]")?.closest('[aria-hidden="true"]')).toBeTruthy();
  await act(async () => fail(new Error("No space")));
  expect(submit.disabled).toBe(false);
  expect(submit.hasAttribute("aria-busy")).toBe(false);
  expect(submit.textContent).toBe("Create");
  expect(s.createCloud).toHaveBeenCalledOnce();
});

it("keeps a timed-out Local create pending after leaving until its row arrives", async () => {
  s.createLocal.mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
  await show();
  await create();
  leave();
  expect(await pendingCreates()).toMatchObject([{ path: prepared.path }]);
  await publishLocalWorkspace();
  expect(await pendingCreates()).toEqual([]);
});

it("keeps the choice when the workspace could not be created", async () => {
  s.createLocal.mockRejectedValueOnce(new Error("No space"));
  await show();
  const model = await choose("codex");
  await create();
  leave();
  await show();
  expect(chosen()).toEqual(model);
});

it("brings each text back with its own model when the project changes, and takes the choice along to a project without one", async () => {
  await show();
  await write("For one");
  const first = await choose("codex");
  await show("two");
  expect([chosen(), text()]).toEqual([first, ""]);
  await write("For two");
  const second = await choose("cursor");
  await show("one");
  expect([chosen(), text()]).toEqual([first, "For one"]);
  await show("two");
  expect([chosen(), text()]).toEqual([second, "For two"]);
});

async function pickLocal(id: string) {
  await act(async () => s.localMenu!.onSelect(id));
  await show(id);
}

it("takes a prompt through successive Local menu picks and back", async () => {
  await show();
  await write("/review the changes");
  for (const id of ["two", "three", "one"]) {
    await pickLocal(id);
    expect(text(), id).toBe("/review the changes");
    expect(app.createComposerDrafts.keysFor("local", "local").map(key => app.parseCreateComposerDraftKey(key)?.project)).toEqual([`/code/${id}`]);
  }
});

it("moves the whole document including its image and linked folder", async () => {
  await show();
  await write("See this");
  const local = (id: string) => app.createComposerDraftKey({ owner: "local", placement: "local", project: `/code/${id}` });
  app.createComposerDrafts.set(local("one"), {
    ...app.createComposerDrafts.get(local("one"))!.draft,
    json: { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "See this" },
      { type: "attachment", attrs: { attachmentId: "image", name: "plan.png", kind: "image" } },
    ] }] },
    attachments: [{ id: "image", name: "plan.png", kind: "image", mimeType: "image/png", size: 12,
      data: "", sourceRecoveryId: "a".repeat(36), validation: { ok: true } }],
    additionalDirectories: ["/shared"],
  });
  await pickLocal("two");
  expect(app.createComposerDrafts.get(local("two"))?.draft).toMatchObject({
    attachments: [{ id: "image", name: "plan.png", sourceRecoveryId: "a".repeat(36) }],
    additionalDirectories: ["/shared"],
  });
  expect(app.createComposerDrafts.get(local("one"))).toBeUndefined();
});

it("leaves an older draft found from an empty box until it is edited", async () => {
  await show("two");
  await write("Parked");
  leave();
  await show();
  await pickLocal("two");
  expect(text()).toBe("Parked");
  await pickLocal("three");
  expect(text()).toBe("");
  await pickLocal("two");
  await write("Revised");
  await pickLocal("one");
  expect(text()).toBe("Revised");
});

it("starts fresh on a sidebar route and keeps both drafts when the destination is occupied", async () => {
  await show();
  await write("First");
  await show("two");
  await pickLocal("one");
  await pickLocal("three");
  expect(text()).toBe("");
  await write("Third");
  await pickLocal("one");
  expect(text()).toBe("First");
  await pickLocal("three");
  expect(text()).toBe("Third");
});

it("takes the prompt to an added folder before it appears in the project list", async () => {
  await show();
  await write("For the new folder");
  s.localMenu!.onOpenProject();
  const added = { id: "new", repoRoot: "/elsewhere/new", name: "New", repoSlug: "new" };
  s.added = added;
  await act(async () => s.openProject.mock.lastCall![0].onSelect(added));
  expect(text()).toBe("For the new folder");
  const key = app.createComposerDraftKey({ owner: "local", placement: "local", project: added.repoRoot });
  expect(app.createComposerDrafts.get(key)?.draft.text).toBe("For the new folder");
});

it("goes along to the cloud with its text, where the cloud has it", async () => {
  await show(null);
  await write("Fix the menu");
  const model = await choose("codex");
  const flip = async (name: string) => { await act(async () => container.querySelector<HTMLElement>(`[role=tab][aria-label="${name}"]`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))); await settle(); };
  await flip("Cloud");
  expect(app.createComposerDrafts.drafts()).toHaveLength(1);
  expect(s.settings.get("create:placement:v1")).toBe("cloud");
  expect([chosen(), text()]).toEqual([model, "Fix the menu"]);
  leave();
  s.cloudAgents = [agent("claude"), agent("codex", { authenticated: false }), agent("cursor")];
  await show(null);
  expect([chosen(), text()]).toEqual([star(), "Fix the menu"]);
  // It waits for the place that has it.
  await write("Fix the menus");
  await flip("This Mac");
  expect([chosen(), text()]).toEqual([model, "Fix the menus"]);
});

it("falls back to the star when the agent is signed out, turned off or gone, or its model is", async () => {
  await show();
  await write("Fix the menu");
  await choose("codex");
  for (const agents of [[agent("claude"), agent("codex", { authenticated: false })], [agent("claude")]]) {
    s.agents = agents;
    await restart();
    await show();
    expect(chosen()).toEqual(star());
  }
  // Its list comes after the page.
  s.agents = null;
  await restart();
  await show();
  expect(text()).toBe("Fix the menu");
  s.agents = [agent("claude")];
  await show();
  expect(chosen()).toEqual(star());
  s.agents = [agent("claude"), agent("codex")];
  await choose("codex", "a-model-of-last-year");
  await restart();
  await show();
  expect(chosen()).toEqual(star());
});

it("chooses the model in the same moment in which the agents arrive, so the open menu grows only once", async () => {
  s.agents = null;
  await show();
  expect(s.picker.value).toBeNull();
  s.agents = [agent("claude")];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  const { flushSync } = await import("react-dom"), noop = () => {};
  flushSync(() => root!.render(createElement(app.TooltipProvider, null,
    createElement(app.DispatcherPage, { active: true, initialProjectId: "one", onOpenProject: noop, onOpenGithubProject: noop, onQuickStart: noop }))));
  expect(chosen()).toEqual(star());
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await settle();
});

it("keeps no permission mode with a text, and starts as every new chat does", async () => {
  await show();
  await write("Fix the menu");
  await choose("codex");
  expect(Object.keys(app.createComposerDrafts.drafts()[0]!.choice!).sort()).toEqual(["agentId", "agentName", "effort", "model", "speed"]);
  const { lastModeId, permissionMode } = app.newChatBornDefaults("codex");
  await restart();
  await show();
  expect(s.mode).toBe(lastModeId ?? app.nativeModeIdForPosture("codex", permissionMode));
});

it("shows the typed text from the first moment on, though the cloud's projects come later", async () => {
  s.settings.set("create:placement:v1", "cloud");
  for (const project of [{ id: "88888888-8888-4888-8888-888888888881", name: "Shop", repositories: [{ repository: "acme/web" }, { repository: "acme/api" }] },
    { id: "88888888-8888-4888-8888-888888888882", name: "Web", repositories: [{ repository: "acme/web" }] }]) {
    Object.assign(s, { project, repositories: [], unread: false });
    await show(null);
    await write(`For ${project.name}`);
    await restart();
    Object.assign(s, { project: null, unread: true });
    await show(null);
    expect(text()).toBe(`For ${project.name}`);
    const before = box();
    await write(`For ${project.name}, now`);
    if (project.repositories.length > 1) {
      s.repositories = [{ ...web, id: "acme/other", name: "other" }];
      await show(null);
      expect(box() === before).toBe(true);
    }
    Object.assign(s, { project, unread: false });
    await show(null);
    expect([text(), box() === before]).toEqual([`For ${project.name}, now`, true]);
    leave();
  }
});

const shop = { id: "88888888-8888-4888-8888-888888888881", name: "Shop", repositories: [{ repository: "acme/shop" }, { repository: "acme/api" }] };
const shopAlone = { ...shop, repositories: shop.repositories.slice(0, 1) };
/** The cloud's list after its project was removed: only acme/web is left. */
const withoutShop = { project: null, repositories: [web], unread: false, stale: false };
const texts = () => app.createComposerDrafts.drafts().map(draft => draft.text);
/** Create was last used for Shop, then the app started again and doesn't know the list yet. */
async function onShop(removed: typeof shop, before?: string) {
  s.settings.set("create:placement:v1", "cloud");
  Object.assign(s, { project: removed, repositories: [web], unread: false });
  await show(null);
  if (before) await write(before);
  await restart();
  Object.assign(s, { project: null, repositories: null, unread: true });
  await show(null);
}

for (const [name, removed] of Object.entries({ "several repositories": shop, "one repository": shopAlone }))
  for (const when of ["before the restart", "before the list arrives"])
    it(`takes words typed ${when} along from a removed project of ${name}`, async () => {
      await onShop(removed, when === "before the restart" ? "Plan it" : undefined);
      if (when !== "before the restart") await write("Plan it");
      const picked = await choose("codex");
      box().focus();
      Object.assign(s, withoutShop);
      await show(null);
      expect([text(), chosen(), texts()]).toEqual(["Plan it", picked, ["Plan it"]]);
      expect(box().contains(document.activeElement)).toBe(true);
      // Moved, not copied: the project that comes back has no text, and the words stand once.
      await restart();
      await show(null);
      expect([text(), chosen(), texts()]).toEqual(["Plan it", picked, ["Plan it"]]);
      Object.assign(s, { project: removed });
      leave();
      await show(null);
      expect(text()).toBe("");
    });

it("puts the words after the text of the project that opens", async () => {
  s.settings.set("create:placement:v1", "cloud");
  await show(null);
  await write("Fix the menu");
  leave();
  await onShop(shop, "Plan it");
  Object.assign(s, withoutShop);
  await show(null);
  const both = ["Fix the menu\n\nPlan it"];
  expect([text(), texts()]).toEqual(["Fix the menu\n\n\n\nPlan it", both]);
  await restart();
  await show(null);
  expect(texts()).toEqual(both);
});

it("keeps the words where they are while the list can't be read, or is an older copy", async () => {
  await onShop(shop, "Plan it");
  Object.assign(s, withoutShop, { stale: true });
  await show(null);
  await write("Plan it well");
  expect([text(), texts()]).toEqual(["Plan it well", ["Plan it well"]]);
  // It was there all the time.
  Object.assign(s, { project: shop, repositories: [web], stale: false });
  await show(null);
  expect([text(), texts()]).toEqual(["Plan it well", ["Plan it well"]]);
  leave();
  Object.assign(s, { project: { ...shop, id: shop.id.replace(/1$/, "2"), name: "Web" } });
  s.dispatch.mockClear();
  await show("cloud-project:x:project:" + s.project!.id);
  expect(text()).toBe("");
  expect(texts()).toEqual(["Plan it well"]);
});

it("keeps the words on screen while no other project can take them", async () => {
  await onShop(shop, "Plan it");
  Object.assign(s, withoutShop, { repositories: [] });
  await show(null);
  expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
});

it("never takes words from one organization to another", async () => {
  await onShop(shop, "Plan it");
  Object.assign(s, withoutShop, { organization: "11111111-1111-4111-8111-111111111112" });
  await show(null);
  expect([text(), texts()]).toEqual(["", ["Plan it"]]);
  Object.assign(s, { organization: ORG, project: shop, repositories: [] });
  await show(null);
  expect(text()).toBe("Plan it");
});

const flip = async (name: string) => { await act(async () => container.querySelector<HTMLElement>(`[role=tab][aria-label="${name}"]`)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))); await settle(); };

it("takes words along that came from This Mac to a project that is gone by then", async () => {
  await onShop(shop);
  await flip("This Mac");
  await write("Plan it");
  await flip("Cloud");
  expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
  Object.assign(s, withoutShop);
  await show(null);
  expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
  leave();
  await show(null);
  expect(text()).toBe("Plan it");
});

it("takes words along that came from This Mac to a project that is removed later, while Create is open", async () => {
  await onShop(shop);
  await flip("This Mac");
  await write("Plan it");
  await flip("Cloud");
  Object.assign(s, { project: shop, repositories: [web], unread: false });
  await show(null);
  expect(text()).toBe("Plan it");
  Object.assign(s, withoutShop);
  await show(null);
  expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
});

const site = { id: "88888888-8888-4888-8888-888888888883", name: "Site", repositories: [{ repository: "acme/site" }, { repository: "acme/docs" }] };
it("recovers a removed Cloud project's other text only after a current read", async () => {
  s.settings.set("create:placement:v1", "cloud");
  Object.assign(s, { projects: [shop, site], chosen: shop.id, repositories: [web] });
  await show(null);
  await write("For Shop");
  leave();
  s.chosen = site.id;
  await show("cloud-project:x:project:" + site.id);
  await write("For Site");
  await restart();
  Object.assign(s, { projects: [site], stale: true });
  await show(null);
  expect(text()).toBe("For Site");
  s.stale = false;
  await show(null);
  expect(text()).toBe("For Site");
  expect(texts()).toHaveLength(2);
  await act(async () => { box().editor.commands.clearContent(true); });
  expect(texts()).toEqual(["For Shop"]);
  expect(text()).toBe("For Shop");
});

const api: Row = { ...web, id: "acme/api", name: "api" };
const pages = { ...site, id: "88888888-8888-4888-8888-888888888884", name: "Pages" };
const link = async (repository: string) => { const { requestCreateLink } = await import("../create-link-request"); await act(async () => requestCreateLink({ repository, branch: null })); };
for (const [name, list, chosenId, choosing] of [
  ["a project in the menu", { projects: [site, pages] }, pages.id, async () => { await act(async () => s.menu!.onSelect(pages.id)); }],
  ["a repository in the menu", { repositories: [web, api] }, api.id, async () => { await act(async () => s.menu!.onSelect(api.id)); }],
  ["a link", { repositories: [web, api] }, api.id, () => link(api.id)],
  ["a new project", { projects: [site] }, pages.id, async () => {
    await act(async () => s.menu!.onNewProject!());
    s.projects = [site, pages];
    await act(async () => s.created!(pages));
  }],
] as const)
  it(`takes words that wait along to another project: ${name}`, async () => {
    await onShop(shop, "Plan it");
    Object.assign(s, withoutShop, { stale: true }, list);
    await show(null);
    expect(text()).toBe("Plan it");
    await choosing();
    await show(null);
    expect([s.chosen, text(), texts()]).toEqual([chosenId, "Plan it", ["Plan it"]]);
    s.stale = false;
    await show(null);
    expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
  });

it("keeps the words in the box when another repository is chosen before the projects are read", async () => {
  for (const removed of [shop, shopAlone]) {
    await onShop(removed, "Plan it");
    Object.assign(s, { repositories: [web, api] });
    await show(null);
    expect(text()).toBe("Plan it");
    await act(async () => s.menu!.onSelect(api.id));
    await show(null);
    expect(text()).toBe("Plan it");
    Object.assign(s, withoutShop, { repositories: [web, api] });
    await show(null);
    expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
    leave();
    app.createComposerDrafts.prune(() => true);
    s.chosen = null;
  }
});

for (const [name, list, picks] of [
  ["projects", { projects: [shop, { ...site, repositories: [{ repository: "Acme/Web" }] }] }, [[site.id, "acme/web"], [shop.id, `project:${shop.id}`]]],
  ["repositories while projects are loading", { repositories: [web, api], unread: true }, [[api.id, api.id], [web.id, web.id]]],
  ["repositories", { repositories: [web, api] }, [[api.id, api.id], [web.id, web.id]]],
] as const)
  it(`takes the prompt between listed Cloud ${name} and back`, async () => {
    s.settings.set("create:placement:v1", "cloud");
    Object.assign(s, list);
    const owner = app.createComposerDraftOwner({ backend: app.CONTROL_PLANE_URL, userId: "member", organizationId: ORG })!;
    await show(null);
    await write("Plan it");
    for (const [id, project] of picks) {
      await act(async () => s.menu!.onSelect(id));
      await show(null);
      expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
      expect(app.createComposerDrafts.get(app.createComposerDraftKey({ owner, placement: "cloud", project }))?.draft.text).toBe("Plan it");
    }
  });

it("takes a new prompt to a newly created Cloud project", async () => {
  s.settings.set("create:placement:v1", "cloud");
  s.projects = [site];
  await show(null);
  await write("For Pages");
  await act(async () => s.menu!.onNewProject!());
  s.projects = [site, pages];
  await act(async () => s.created!(pages));
  await show(null);
  expect([s.chosen, text(), texts()]).toEqual([pages.id, "For Pages", ["For Pages"]]);
});

it("leaves words with their project when another one is chosen while theirs is there", async () => {
  await onShop(shop, "Plan it");
  Object.assign(s, { projects: [shop, site], repositories: [web], unread: false });
  await show(null);
  await act(async () => s.menu!.onSelect(site.id));
  await show(null);
  expect([text(), texts()]).toEqual(["", ["Plan it"]]);
  await act(async () => s.menu!.onSelect(shop.id));
  await show(null);
  expect(text()).toBe("Plan it");
});

it("moves no words while their workspace is being created, and none that were sent", async () => {
  s.settings.set("create:placement:v1", "cloud");
  Object.assign(s, { project: shop, repositories: [web] });
  let done!: (value: object) => void, failed!: (error: Error) => void;
  const start = async () => { s.createCloud.mockReturnValueOnce(new Promise((resolve, reject) => { done = resolve; failed = reject; })); Object.assign(s, { project: shop }); await show(null); await write("Plan it"); await create(); Object.assign(s, withoutShop); await show(null); };
  await start();
  expect([s.createCloud.mock.calls.length, text(), texts()]).toEqual([1, "Plan it", ["Plan it"]]);
  await act(async () => failed(new Error("No space")));
  await show(null);
  expect([text(), texts()]).toEqual(["Plan it", ["Plan it"]]);
  await act(async () => { box().editor.commands.clearContent(true); });
  await start();
  await act(async () => done({ id: "33333333-3333-4333-8333-333333333333", organizationId: ORG }));
  await show(null);
  expect(texts()).toEqual([]);
});

it("reads this Mac's agents again when the model menu is opened after they couldn't be read", async () => {
  s.agents = [];
  await show();
  s.loadAgents.mockClear();
  act(() => s.picker.onOpen?.());
  expect(s.loadAgents).toHaveBeenCalledOnce();
  expect(s.retryCloud).not.toHaveBeenCalled();
});

it("reads the cloud's agents again when the model menu is opened after they couldn't be read", async () => {
  s.settings.set("create:placement:v1", "cloud");
  s.cloudAgents = null;
  s.retryCloud.mockClear();
  await show(null);
  expect([s.picker.agents, s.picker.agentsFailed]).toEqual([null, false]);
  act(() => s.picker.onOpen?.());
  expect(s.retryCloud).not.toHaveBeenCalled();
  leave();
  s.cloudFailed = true;
  await show(null);
  expect(s.picker.agentsFailed).toBe(true);
  act(() => s.picker.onOpen?.());
  expect(s.retryCloud).toHaveBeenCalledOnce();
});

it("waits for no agents where there is no cloud to have them", async () => {
  s.settings.set("create:placement:v1", "cloud");
  Object.assign(s, { cloudAgents: null, noCloud: true });
  await show(null);
  expect(s.picker.agents).toEqual([]);
});

/** Two sections of the person's own, and what Create's picker and box show. */
async function withSections() {
  const [sections, choice] = await Promise.all([import("../../../state/sidebar-sections"), import("../create-section")]);
  const make = (name: string) => {
    const made = sections.createOwnSection("local", name);
    if (!made.ok) throw new Error(made.reason);
    return made.value.id;
  };
  const shown = () => [container.querySelector("[data-create-section-trigger]")?.getAttribute("aria-label")?.replace("Section: ", ""), text()];
  return { ...choice, sections, week: make("This week"), later: make("Later"), shown };
}

it("keeps a prompt's section when its words move to the project that Create finds or makes", async () => {
  const { openCreateSection, week, shown } = await withSections();
  Object.assign(s, { repositories: null, unread: true });
  openCreateSection(week);
  await show(null);
  await write("Plan it");
  await flip("Cloud");
  expect(shown()).toEqual(["This week", "Plan it"]);
  // The cloud's list arrives.
  Object.assign(s, { repositories: [web], unread: false });
  await show(null);
  expect(shown()).toEqual(["This week", "Plan it"]);
  // Its project is removed somewhere else.
  const shop = { id: "88888888-8888-4888-8888-888888888881", name: "Shop", repositories: [{ repository: "acme/shop" }, { repository: "acme/api" }] };
  Object.assign(s, { projects: [shop], repositories: [] });
  await show(null);
  expect(shown()).toEqual(["This week", "Plan it"]);
});

it("opens another repository's prompt with its own section, while one is on screen", async () => {
  const { openCreateSection, week, later, shown } = await withSections();
  const open = (project: string, id?: typeof week | null) => act(async () => { openCreateSection(id); await show(project); });
  await open("one", later);
  await write("For one");
  await open("two", week);
  expect(shown()).toEqual(["This week", ""]);
  await write("For two");
  await open("one");
  expect(shown()).toEqual(["Later", "For one"]);
  await open("two", null);
  expect(shown()).toEqual(["None", "For two"]);
  await open("one");
  expect(shown()).toEqual(["Later", "For one"]);
});

it("leaves this Mac's prompt alone when a + leads to another computer", async () => {
  const { openCreateSection, week, shown } = await withSections();
  const hostId = "33333333-3333-4333-8333-333333333333";
  s.machines = [{ hostId, pairing: "pair-a", name: "Studio", connected: true }];
  await show("one");
  await write("For one");
  await act(async () => { openCreateSection(week); await show(`remote://${hostId}/44444444-4444-4444-8444-444444444444`); });
  expect(container.querySelector("[data-remote]")).not.toBeNull();
  leave();
  s.machines = [];
  openCreateSection();
  await show("one");
  expect(shown()).toEqual(["None", "For one"]);
});

it("leaves the section of the next workspace alone when this Mac answers late", async () => {
  const { openCreateSection, week, later, shown, sections } = await withSections();
  let ready!: () => void;
  s.prepared = new Promise(resolve => { ready = resolve; });
  openCreateSection(week);
  await show();
  await write("Fix the menu");
  await create();
  leave();
  const { useWorkspaceStore } = await import("../../../state/store");
  useWorkspaceStore.setState({ activePage: "create" });
  openCreateSection(later);
  await show("two");
  await act(async () => ready());
  await settle();
  expect(sections.ownSections("local").map(section => section.workspaceIds)).toEqual([["ws"], []]);
  expect(await pendingCreates()).toEqual([]);
  expect(shown()).toEqual(["Later", ""]);
});

it("puts a new Local workspace in its section, and gives the section back with the prompt when it can't be made", async () => {
  const { openCreateSection, week, sections, shown } = await withSections();
  const pending = await import("../../../state/pending-workspaces");
  const placed = () => sections.ownSections("local")[0]!.workspaceIds;
  const label = () => shown()[0];
  let refuse!: (error: Error) => void;
  s.createLocal.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  openCreateSection(week);
  await show();
  await write("Fix the menu");
  expect(label()).toBe("This week");
  await create();
  expect(placed()).toEqual(["ws"]);
  expect(pending.usePendingWorkspacesStore.getState().creates).toMatchObject([{ sectionId: week }]);
  // The next one starts at None.
  leave();
  await show();
  expect(label()).toBe("None");
  await act(async () => refuse(new Error("Refused")));
  await settle();
  expect([placed(), pending.usePendingWorkspacesStore.getState().creates]).toEqual([[], []]);
  expect(label()).toBe("This week");
  leave();
  await show();
  expect(label()).toBe("This week");
});

it("comes back to the last unsent prompt with its section, or with the one whose + was pressed", async () => {
  const { openCreateSection, week, later, shown } = await withSections();
  const { reopenCreateDraft } = await import("../../../state/create-draft-target");
  // What the sidebar's + and a section's + do.
  const reopen = (id?: typeof week) => act(async () => { reopenCreateDraft(); openCreateSection(id); await show(null); });
  openCreateSection(week);
  await show("one");
  await write("For one");
  openCreateSection();
  await show("two");
  expect(shown()).toEqual(["None", ""]);
  await reopen();
  expect(shown()).toEqual(["This week", "For one"]);
  await reopen(later);
  expect(shown()).toEqual(["Later", "For one"]);
  leave();
  await reopen();
  expect(shown()).toEqual(["Later", "For one"]);
  // Its repository is removed while another one is on screen: the words come along, and so does their section.
  openCreateSection();
  await show("two");
  await act(async () => app.createComposerDrafts.removeLocalProject(root => root === "/code/one"));
  await reopen();
  expect([...shown(), app.createComposerDrafts.keysFor("local", "local").map(key => app.parseCreateComposerDraftKey(key)?.project)]).toEqual(["Later", "For one", ["/code/two"]]);
});

it("keeps the section whose + was pressed when the prompt's project is gone by then", async () => {
  const { openCreateSection, week, later, shown } = await withSections();
  const { reopenCreateDraft } = await import("../../../state/create-draft-target");
  s.settings.set("create:placement:v1", "cloud");
  for (const [before, pressed, after] of [[null, week, "This week"], [later, week, "This week"], [later, undefined, "Later"]] as const) {
    s.repositories = [web, api];
    openCreateSection(before);
    await show(null);
    await write("For web");
    leave();
    s.repositories = [api];
    await act(async () => { reopenCreateDraft(); openCreateSection(pressed); await show(null); });
    expect(shown()).toEqual([after, "For web"]);
    await act(async () => { box().editor.commands.clearContent(true); });
    leave();
    app.createComposerDrafts.prune(() => true);
  }
});

it("gives a text that comes back to an emptied box its own section", async () => {
  const { openCreateSection, week, later, shown } = await withSections();
  for (const [own, name] of [[later, "Later"], [null, "None"]] as const) {
    openCreateSection(own);
    await show("one");
    await write("For one");
    openCreateSection(week);
    await show("two");
    await write("For two");
    await act(async () => app.createComposerDrafts.removeLocalProject(root => root === "/code/one"));
    expect(shown()).toEqual(["This week", "For two"]);
    await act(async () => { box().editor.commands.clearContent(true); });
    expect(shown()).toEqual([name, "For one"]);
    leave();
    app.createComposerDrafts.prune(() => true);
  }
});
