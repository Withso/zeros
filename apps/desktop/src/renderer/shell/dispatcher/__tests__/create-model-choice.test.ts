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
  picker: null as never as { value: { agentId: string; model: string | null } | null; effort: string; speed: string; onChange(next: object): void; onConfigure(next: object): void },
  unread: false,
  /** The last read of the list failed, or it is an older copy. */
  stale: false,
  organization: "11111111-1111-4111-8111-111111111111",
  mode: null as string | null,
  dispatch: vi.fn(),
  createCloud: vi.fn(),
  createLocal: vi.fn(async (_input: object) => ({})),
}));
vi.mock("../agent-model-picker", () => ({ AgentModelPicker: (props: typeof s.picker) => { s.picker = props; return null; } }));
vi.mock("../../../features/agent/composer-pills", async original => ({ ...(await original<object>()),
  PermissionToggle: ({ currentModeId }: { currentModeId: string | null }) => { s.mode = currentModeId; return null; } }));
vi.mock("../../../platform/settings", () => ({
  getSetting: (key: string, fallback: unknown) => (s.settings.has(key) ? s.settings.get(key) : fallback),
  setSetting: (key: string, value: unknown) => s.settings.set(key, value),
}));
vi.mock("../../../config/release-channel", async original => ({ ...(await original<object>()), isFeatureEnabled: () => true }));
vi.mock("../../../features/remote-hosts/remote-workspaces-sync", () => ({ useRemoteMachines: () => [], remoteMachines: () => [] }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...(await original<object>()), useMyUserId: () => "me" }));
vi.mock("../../../state/cloud-workspace-create", () => ({ createCloudWorkspaceWithPending: (...args: unknown[]) => s.createCloud(...args) }));
vi.mock("../cloud-create-outcome", async original => ({ ...(await original<object>()), watchCloudCreateOutcome: () => {} }));
vi.mock("../../../platform/git", async original => ({ ...(await original<object>()),
  workspacePrepareCreate: async () => ({ workspaceId: "ws", path: "/code/workspaces/ws", branch: "zeros/task", repoSlug: "one" }), workspaceCreate: s.createLocal }));
vi.mock("../../../state/use-organization-projects", () => {
  const projects = ["one", "two"].map(id => ({ id, name: id, repoRoot: `/code/${id}`, repoSlug: id }));
  return { useOrganizationProjects: () => ({ projects }) };
});
vi.mock("../../../features/team/cloud-workspace-pause", () => ({ useOrganizationCloudPaused: () => false, CloudWorkspacePausedNotice: () => null }));
vi.mock("../../../features/team/team-store", async original => {
  const organization = { id: "11111111-1111-4111-8111-111111111111", name: "Acme", isPersonal: false, workspaceCapabilities: { local: false, cloud: true } };
  return { ...(await original<object>()), getActiveOrganizationIdSnapshot: () => organization.id, getActiveCloudOrganizationIdSnapshot: () => organization.id,
    getActiveOrganizationSnapshot: () => organization, useActiveOrganization: () => organization };
});
vi.mock("../../../state/store", async original => ({ ...(await original<object>()), useWorkspaceDispatch: () => s.dispatch, useChats: () => [], useActiveChatId: () => null }));
vi.mock("../../../features/agent/agents-cache", async original => ({ ...(await original<object>()), useAgentsSnapshot: () => s.agents, loadAgents: async () => [] }));
vi.mock("../cloud-create-agents", async original => ({ ...(await original<object>()), useCloudCreateAgents: () => s.cloudAgents }));
vi.mock("../../../features/agent/sessions-hooks", () => ({ useAgentSessions: () => ({ listAgents: vi.fn() }) }));
vi.mock("../../../platform/bridge/use-bridge", () => ({ useBridgeStatus: () => "disconnected" }));
vi.mock("../../../platform/runtime", async original => ({ ...(await original<object>()), useNativeRuntime: () => ({ ready: false, expectedElectron: false }) }));
vi.mock("../create-from-source", () => ({ CreateFromSource: () => null, warmCreateSourceProject: () => {}, LocalCreateTarget: () => null }));
vi.mock("../cloud-computer-source", () => ({ CloudComputerSourcePicker: () => null, computerSourceReadKey: () => "source", computerBranchBase: () => null, warmComputerSources: () => {}, CloudCreateTarget: () => null }));
vi.mock("../cloud-create", () => ({
  useCloudCreate: (_active: boolean, _source: unknown, _preferred: unknown, _intent: unknown, placement?: "local" | "cloud") => {
    const computerMode = placement === "cloud", row = s.project ? { id: s.project.repositories[0]!.repository, owner: "acme", name: "web", defaultBranch: "main" } : s.repositories?.[0] ?? null;
    return { reason: null, checking: false, organization: { id: ORG, name: "Acme" }, cloudOrganization: { id: ORG }, computerMode, computerOwner: JSON.stringify(["member", s.organization]),
      repository: computerMode && row ? { owner: row.owner, repo: row.name } : null, baseBranch: null, computerRepository: computerMode ? row : null, rememberedRepositoryId: null,
      computerRepositories: s.repositories ?? undefined, listRead: !s.unread && !s.stale && s.repositories !== null, selectComputerRepository: () => {}, projects: null, project: computerMode ? s.project : null, projectBases: {},
      githubLevels: { key: "levels", connections: s.unread ? undefined : null, projects: undefined, refresh: () => {} }, sourceOwner: computerMode && row ? "owner" : null, computerBase: null, defaultBranch: "main",
      refreshComputer: () => {}, recoverComputerError: () => null, isCurrentComputerSource: () => true, warm: () => {}, warmAccess: () => {}, warmRepositoryAccess: () => {},
      computerRequired: false, computerReason: null, canManageComputer: false, warmComputer: () => {} };
  },
}));

const agent = (id: string, change = {}) => ({ id, name: id, version: "1", description: "", installed: true, authenticated: true, ...change });
const web: Row = { id: "acme/web", owner: "acme", name: "web", defaultBranch: "main" };
let container: HTMLDivElement, root: Root | null = null;
const load = async () => ({
  ...(await import("../dispatcher-modal")), ...(await import("../../../shared/ui/primitives/tooltip")), ...(await import("../../../state/create-composer-drafts")),
  ...(await import("../../../features/agent/model-catalog")), ...(await import("../../../features/agent/new-chat-defaults")), ...(await import("../create-placement")),
});
let app: Awaited<ReturnType<typeof load>>;
const settle = () => act(async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
async function show(project: string | null = "one") {
  root ??= createRoot(container);
  const noop = () => {};
  act(() => root!.render(createElement(app.TooltipProvider, null,
    createElement(app.DispatcherPage, { active: true, initialProjectId: project, onOpenProject: noop, onOpenGithubProject: noop, onQuickStart: noop }))));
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
const create = async () => { await act(async () => container.querySelector<HTMLButtonElement>("[data-create-submit]")!.click()); await settle(); };

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  s.settings.clear();
  s.settings.set("create:placement:v1", "local");
  Object.assign(s, { agents: [agent("claude"), agent("codex"), agent("cursor")], cloudAgents: [agent("claude"), agent("codex"), agent("cursor")], repositories: [web], project: null, unread: false, stale: false, organization: ORG });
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
