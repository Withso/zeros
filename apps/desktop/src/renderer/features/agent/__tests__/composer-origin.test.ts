// @vitest-environment jsdom
import { act, createElement as h, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { composerPrsCache, createBranchCatalogCache } from "../../../state/read-caches";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor";
import type { SuggestionStore } from "../composer-editor/suggestion";

const reads = vi.hoisted(() => ({ catalog: vi.fn(), list: vi.fn() }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), gitRepoBranchCatalog: reads.catalog, ghPrList: reads.list }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), useNativeRuntime: () => ({ ready: true }) }));
vi.mock("../composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { menu = store; return null; },
}));

const alias = "git@work:team/project.git", githubUrl = "https://github.com/team/project";
let menu: SuggestionStore, api: ComposerEditorApi, root: ReturnType<typeof createRoot>;
function Box({ originUrl, repoRoot = "/repo" }: { originUrl: string; repoRoot?: string }) {
  api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, placeholder: "Message",
    cwd: "/checkout", originRepoRoot: repoRoot, originUrl, availableCommands: [], discoverSkills: false,
    stageIntoContextGraph: false, onSubmit: () => {},
  });
  return h(TooltipProvider, null, h(Fragment, null, api.editorContent, api.suggestionPopup));
}
async function open(originUrl: string, repoRoot?: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(Box, { originUrl, repoRoot })));
  await act(async () => { api.editor!.commands.insertContent({ type: "text", text: "#" }); });
}
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  createBranchCatalogCache.clear();
  composerPrsCache.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps # open on cold start and lists once the origin alias resolves", async () => {
  let finish!: () => void;
  reads.catalog.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ effectiveRemote: "upstream", remotes: [{ name: "origin", url: alias, githubUrl, isGitHub: true }] });
  }));
  reads.list.mockResolvedValue([{ number: 42, title: "Fix" }]);
  await open(alias);
  expect(reads.list).not.toHaveBeenCalled();
  expect(menu.getSnapshot()).toMatchObject({ open: true, status: "loading" });
  await act(async () => finish());
  expect(reads.catalog).toHaveBeenCalledWith({ repoRoot: "/repo", fetch: false });
  expect(reads.list.mock.calls).toEqual([[{ originUrl: githubUrl, state: "open" }]]);
  expect(menu.getSnapshot()).toMatchObject({ status: "ready", items: [{ number: 42 }] });
});

it("keeps the # error when alias discovery fails", async () => {
  reads.catalog.mockRejectedValue(new Error("offline"));
  reads.list.mockRejectedValue(new Error("unsupported host"));
  await open(alias);
  expect(reads.list).toHaveBeenCalledWith({ originUrl: alias, state: "open" });
  expect(menu.getSnapshot().status).toBe("error");
});

it("ignores a late alias after switching projects and reuses it on return", async () => {
  let finish!: () => void;
  reads.catalog.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ remotes: [{ name: "origin", url: alias, githubUrl, isGitHub: true }] });
  }));
  const other = "https://github.com/other/repo";
  reads.list.mockResolvedValueOnce([{ number: 8, title: "Other" }]).mockResolvedValueOnce([]);
  await open(alias);
  await act(async () => root.render(h(Box, { originUrl: other, repoRoot: "/other" })));
  await act(async () => finish());
  expect(menu.getSnapshot()).toMatchObject({ status: "ready", items: [{ number: 8 }] });
  expect(reads.list.mock.calls).toEqual([[{ originUrl: other, state: "open" }]]);
  await act(async () => root.render(h(Box, { originUrl: alias })));
  expect(reads.catalog).toHaveBeenCalledOnce();
  expect(reads.list).toHaveBeenLastCalledWith({ originUrl: githubUrl, state: "open" });
  expect(menu.getSnapshot()).toMatchObject({ status: "ready", items: [] });
});

it.each([
  ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ["another computer", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
])("never consults the Local catalog for %s", async (_, repoRoot) => {
  reads.list.mockResolvedValue([]);
  await open(alias, repoRoot);
  expect(reads.catalog).not.toHaveBeenCalled();
});
