// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AutoFixChange } from "../../platform/bridge/workspace-bridge";
import type { PaletteEntry } from "../command-palette-model";
import { resetAutoFixForTesting, startAutoFix } from "../pr/auto-fix";
import { useWorkspaceStore } from "../../state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  live: [] as unknown[], active: {} as Record<string, unknown>, palette: { entries: [] as PaletteEntry[], onSelect: (_entry: PaletteEntry): unknown => undefined },
}));
vi.mock("../command-palette", () => ({ CommandPalette: (props: typeof mocks.palette) => { mocks.palette = props; return null; } }));
vi.mock("../add-project-provider", () => ({ useAddProject: () => ({}) }));
vi.mock("../pr/use-request-review", () => ({ useRequestReview: () => ({ request: () => true, disabledReason: null }) }));
vi.mock("../../features/agent/sessions-hooks", async (original) => ({ ...await original<object>(), useAgentSessions: () => ({}) }));
vi.mock("../../state/use-active-workspace", () => ({ useActiveWorkspace: () => mocks.active }));
vi.mock("../../state/use-projects", async (original) => ({ ...await original<object>(), useLiveWorkspaces: () => ({ workspaces: mocks.live, loading: false }) }));
vi.mock("../command-palette-model", async (original) => ({ ...await original<object>(), paletteWorkspacesForOwner: (rows: unknown) => rows }));
const git = vi.hoisted(() => ({ branch: "fix" as string | null }));
vi.mock("../../platform/git", async (original) => ({ ...await original<object>(), workspaceInspectFolder: async () => ({ isRepo: true, hasCommits: true, branch: git.branch }) }));
const { CommandPaletteController } = await import("../command-palette-controller");

const local = { id: "ws", path: "/work", repoRoot: "/repo", repoSlug: "o/r", branch: "fix", baseBranch: "main", placement: "local", present: true, archivedAt: null, prNumber: 42, prState: "ready", organizationId: null };
const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
let root: Root | undefined, stop: (() => void) | undefined;
const before = useWorkspaceStore.getState();
afterEach(() => { act(() => root?.unmount()); root = undefined; stop?.(); resetAutoFixForTesting(); useWorkspaceStore.setState(before, true); });

async function palette(workspace: Record<string, unknown>, rows: { paused: boolean }[] = []) {
  const set = vi.fn(async ({ on, chatId }: AutoFixChange) => on ? [{ workspaceId: "ws", prNumber: 42, chatId: chatId!, paused: false }] : []);
  stop = startAutoFix({ executionIdentity: { kind: "local" }, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as never,
    { list: async () => rows.map((row) => ({ workspaceId: "ws", prNumber: 42, chatId: "chat", ...row })), set, again: async () => {} });
  useWorkspaceStore.setState({ activePage: "workspace", activeChatId: "chat", chats: [{ id: "chat", folder: "/work", title: "Fix" }] } as never);
  mocks.live = [workspace];
  mocks.active = { workspace, repositoryWorkspace: workspace, project: null, folder: workspace.path, repository: null, loading: false };
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(CommandPaletteController, { onDismiss: () => {}, onShowShortcuts: () => {}, revealWorkbench: () => {}, toggleWorkbench: () => {} } as never)));
  return set;
}
const offered = () => mocks.palette.entries.filter((entry) => /auto-fix/i.test(entry.label));
const labels = () => offered().map((entry) => entry.label);

it("turns Auto-fix on for the open chat, and then offers to turn it off", async () => {
  const set = await palette(local);
  expect(labels()).toEqual(["Turn on Auto-fix"]);
  expect(offered()[0]).toMatchObject({ group: "Git" });
  await act(async () => { mocks.palette.onSelect(offered()[0]!); });
  expect(set.mock.calls).toEqual([[{ workspaceId: "ws", prNumber: 42, chatId: "chat", on: true }]]);
  expect(labels()).toEqual(["Turn off Auto-fix"]);
  await act(async () => { mocks.palette.onSelect(offered()[0]!); });
  expect(set.mock.calls[1]![0].on).toBe(false);
});

it("isn't offered while no branch is checked out", async () => {
  git.branch = null;
  await palette(local);
  git.branch = "fix";
  expect(mocks.palette.entries.length).toBeGreaterThan(0);
  expect(labels()).toEqual([]);
});

it("is offered before the pull request's own state is known", async () => {
  await palette({ ...local, prState: null });
  expect(labels()).toEqual(["Turn on Auto-fix"]);
});

it("offers to turn a paused one on again", async () => {
  await palette(local, [{ paused: true }]);
  expect(labels()).toEqual(["Turn on Auto-fix"]);
});

it.each([
  ["without a pull request", { ...local, prNumber: null, prState: null }],
  ["with a merged one", { ...local, prState: "merged" }],
  ["with a closed one", { ...local, prState: "closed" }],
  ["in the cloud", { ...local, id: CLOUD, path: CLOUD, repoRoot: CLOUD, placement: "cloud", organizationId: "org" }],
  ["on another computer", { ...local, id: "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", path: "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222" }],
])("isn't offered %s", async (_case, workspace) => {
  await palette(workspace);
  expect(mocks.palette.entries.length).toBeGreaterThan(0);
  expect(labels()).toEqual([]);
});

it("is offered for an organization's workspace on this Mac", async () => {
  await palette({ ...local, organizationId: "11111111-1111-4111-8111-111111111111" });
  expect(labels()).toEqual(["Turn on Auto-fix"]);
});
