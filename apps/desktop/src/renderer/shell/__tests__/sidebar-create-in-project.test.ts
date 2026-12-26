// @vitest-environment jsdom
// Create in a project of several repositories: the server's first answer doesn't name them, so the workspace counts as one
// of its first repository until the complete document moves it to the project. The window has to stay with it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudV2Document, CloudV2WorkspaceReplySchema } from "../../platform/cloud-v2";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspaces";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const organizationId = "11111111-1111-4111-8111-111111111111", creatorUserId = "99999999-9999-4999-8999-999999999999";
const io = vi.hoisted(() => ({ local: [] as unknown[], context: {} as Record<string, unknown>, engine: { status: "connected", executionIdentity: { kind: "local", sidecar: "active" }, on: () => () => {}, request: async () => ({ type: "WORKSPACE_RESPONSE", result: {} }) } }));
vi.mock("../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => io.engine }));
vi.mock("../../config/release-channel", async original => ({ ...await original<object>(), isFeatureEnabled: () => true }));
vi.mock("../../features/team/team-store", async original => ({ ...await original<object>(), useActiveOrganizationContext: () => io.context }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({ hydrateChat: async () => {} }) }));
vi.mock("../add-project-provider", async original => ({ ...await original<object>(), useAddProject: () => ({}) }));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", user: null }) }));
vi.mock("../../platform/bridge/use-bridge", async original => ({ ...await original<object>(), useBridge: () => null }));
vi.mock("../../platform/git", async original => ({ ...await original<object>(), workspaceListSnapshot: async ({ repoSlug }: { repoSlug?: string }) => {
  const { getCloudWorkspaceRows } = await import("../../state/cloud-workspace-catalog");
  const workspaces = [...getCloudWorkspaceRows(), ...io.local as ReturnType<typeof getCloudWorkspaceRows>].filter(row => !repoSlug || row.repoSlug === repoSlug);
  return { workspaces, confirmedLocalWorkspaces: true, confirmedCloudWorkspaces: true };
} }));
const { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog, getCloudWorkspaceRows, subscribeCloudWorkspaceRows } = await import("../../state/cloud-workspace-catalog");
const { notifyProjectsChanged, notifyWorkspacesChanged, peekWorkspacesFor } = await import("../../state/use-projects");
const { selectActiveFolder, useWorkspaceStore } = await import("../../state/store");
const { AppSidebar } = await import("../app-sidebar");

const key = (n: number) => `cloud://${organizationId}/${String(n).repeat(8)}-2222-4222-8222-222222222222`;
const document = (n: number, patch: Partial<CloudWorkspaceDocument> = {}): CloudWorkspaceDocument => ({ ...cloudV2Document(CloudV2WorkspaceReplySchema.parse({ workspace: {
  id: key(n).split("/").pop(), organizationId, creatorUserId, name: `w-${n}`, repository: "withso/api", branch: `zeros/w-${n}`, baseBranch: "main", state: "running",
  errorCode: null, createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z", version: 2,
  capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: [] } } }).workspace), version: 1, ...patch });
const repository = (folder: string) => ({ repository: `withso/${folder}`, checkoutPath: `/home/user/two/${folder}`, branch: "zeros/w", baseBranch: "main" });
const complete = (n: number) => document(n, { version: 2, root: "/home/user/two", checkoutPath: "/home/user/two/api",
  project: { id: "88888888-8888-4888-8888-888888888888", name: "two" }, repositories: [repository("api"), repository("web")] } as never);

let root: Root, off: () => void;
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
beforeEach(() => {
  io.context = { organization: { id: organizationId, name: "Personal", isPersonal: true, workspaceCapabilities: { cloud: true } }, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready" };
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  off = subscribeCloudWorkspaceRows(change => {
    if (change.projectsChanged) notifyProjectsChanged();
    for (const slug of change.repoSlugs) notifyWorkspacesChanged(slug, change.workspaceIds);
  });
  root = createRoot(window.document.body.appendChild(window.document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); off(); clearCloudWorkspaceCatalog(); io.local = []; localStorage.clear(); notifyProjectsChanged(); vi.unstubAllGlobals(); });

const place = () => { const state = useWorkspaceStore.getState(); return state.activePage === "workspace" ? selectActiveFolder(state) : state.activePage; };
const take = async (...documents: CloudWorkspaceDocument[]) => {
  await act(async () => { for (const one of documents) acceptCloudWorkspaceDocument(one); });
  await settle();
};
/** Create's answer, which doesn't name the repositories, and the window opening it. */
const create = async (n: number) => {
  await act(async () => {
    acceptCloudWorkspaceDocument(document(n));
    useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: key(n), repoRoot: key(n), chatId: null });
  });
  await settle();
  expect(place()).toBe(key(n));
};
const listed = (n: number) => peekWorkspacesFor(getCloudWorkspaceRows().find(row => row.id === key(n))!.repoSlug)?.map(row => row.id).sort();

it.each([["a project that is already there", [document(2), complete(5)]], ["a new project", [document(2)]]] as const)(
  "stays with the new workspace when it moves from its first repository to %s", async (_name, before) => {
    await take(...before);
    await act(async () => { root.render(createElement(AppSidebar, {})); });
    await settle();
    await create(6);
    expect(listed(6)).toEqual([key(2), key(6)]);
    await take(complete(6));
    expect(listed(6)).toEqual([...before.slice(1).map(() => key(5)), key(6)]);
    expect(place()).toBe(key(6));
  });

it("still leaves a worktree of this Mac that is really gone, for another one of its repository", async () => {
  const worktree = (name: string) => ({ id: name, path: `/repo/.zeros/worktrees/app/${name}`, repoRoot: "/repo", repoSlug: "app", branch: name, baseBranch: "main",
    placement: "local", present: true, archivedAt: null, createdAt: 1, kind: "code", organizationId: null });
  localStorage.setItem("zeros-projects-v1", JSON.stringify([{ id: "app", name: "app", repoRoot: "/repo", repoSlug: "app", originUrl: null, addedAt: 1 }]));
  notifyProjectsChanged();
  io.local = [worktree("one"), worktree("two")];
  await act(async () => { root.render(createElement(AppSidebar, {})); });
  await act(async () => { useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: worktree("two").path, repoRoot: "/repo", chatId: null }); });
  await settle();
  expect(place()).toBe(worktree("two").path);
  io.local = [worktree("one")];
  await act(async () => { notifyWorkspacesChanged("app"); });
  await settle();
  expect(place()).toBe(worktree("one").path);
});
