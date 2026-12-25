// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const row = (path: string) => ({ id: path, path, repoRoot: project, repoSlug: "two", branch: "feature", baseBranch: "main", placement: "cloud", present: true, archivedAt: null });
const mocks = vi.hoisted(() => ({ live: [] as unknown[], active: {} as Record<string, unknown>, review: vi.fn((_workspace: { path: string } | null, _enabled: boolean) => ({ request: () => true, disabledReason: null })) }));
vi.mock("../command-palette", () => ({ CommandPalette: () => null }));
vi.mock("../add-project-provider", () => ({ useAddProject: () => ({}) }));
vi.mock("../pr/use-request-review", () => ({ useRequestReview: mocks.review }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({}) }));
vi.mock("../../state/use-active-workspace", () => ({ useActiveWorkspace: () => mocks.active }));
vi.mock("../../state/use-projects", async original => ({ ...await original<object>(), useLiveWorkspaces: () => ({ workspaces: mocks.live, loading: false }) }));
vi.mock("../command-palette-model", async original => ({ ...await original<object>(), paletteWorkspacesForOwner: (rows: unknown) => rows }));
const { CommandPaletteController } = await import("../command-palette-controller");

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; mocks.review.mockClear(); });
const asked = (workspace: unknown, repositoryWorkspace: unknown) => {
  mocks.live = [workspace];
  mocks.active = { workspace, repositoryWorkspace, project: null, folder: (workspace as { path: string }).path, repository: null, loading: false };
  root = createRoot(document.createElement("div"));
  act(() => root!.render(createElement(CommandPaletteController, { onDismiss: () => {}, onShowShortcuts: () => {}, revealWorkbench: () => {}, toggleWorkbench: () => {} } as never)));
  return mocks.review.mock.lastCall![0]?.path;
};

it("Review changes asks about the repository the side area shows, and the workspace itself where it is one", () => {
  expect(asked(row(project), row(`${project}/web`))).toBe(`${project}/web`);
  act(() => root!.unmount());
  const one = row(project);
  expect(asked(one, one)).toBe(project);
});
