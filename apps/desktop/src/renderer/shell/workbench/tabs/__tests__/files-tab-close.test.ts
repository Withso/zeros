// @vitest-environment jsdom
import { createElement as h, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "../../../../state/store";
import { workbenchScopeForFolder } from "../../../../state/workspace-store";
import { TooltipProvider } from "../../../../shared/ui/primitives";
import { createFilesTab, defaultScopeFor, type WorkbenchTab } from "../../tab-model";
import { resetWorkbenchEditorDirtyForTests, takeWorkbenchEditorClosing } from "../code-editor/editor-state";
import { FilesTab } from "../files-tab";

// The head of an open file, and the list beside it.
vi.mock("../file-viewer", () => ({
  FileViewer: (props: { path: string; headerTrailing?: ReactNode; bodyTrailing?: ReactNode }) =>
    h("section", { "data-file": props.path }, props.headerTrailing, props.bodyTrailing),
}));
vi.mock("../file-group-viewer", () => ({ FileGroupViewer: () => null }));
vi.mock("../workspace-file-tree", () => ({ WorkspaceFileTree: () => h("div", { "data-tree": "" }) }));
vi.mock("../design-files-pane", () => ({ DesignFilesPane: () => null, useHasDesignSection: () => false }));
vi.mock("../files-search-sidebar", () => ({ FilesSearchSidebar: () => null }));
vi.mock("../working-directories-panel", () => ({ WorkingDirectoriesPanel: () => null, canPickWorkingDirectories: () => false }));
vi.mock("../working-directories-cache", () => ({ prefetchWorkingDirectories: () => {} }));
vi.mock("../../../use-git-refresh-key", () => ({ useGitRefreshKey: () => 0 }));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: null }) }));
vi.mock("@/renderer/state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, project: null }) }));
vi.mock("../../use-open-file", () => ({ useOpenFileInWorkbench: () => () => {} }));

let root: Root | undefined, initial: ReturnType<typeof useWorkspaceStore.getState>, scope = "";
const workbench = () => useWorkspaceStore.getState().workbenchByScope[scope]!;
const shown = () => workbench().tabs.find(tab => tab.id === workbench().activeId)!;

function Shown() {
  const tab = useWorkspaceStore(state => state.workbenchByScope[scope]!.tabs.find(item => item.id === state.workbenchByScope[scope]!.activeId)!);
  return tab.type === "files" ? h(FilesTab, { tab, active: true, scope }) : null;
}

/** The workspace's Files with `path` open: in its own tab, or in one beside it. */
function open(folder: string, path: string, extra = false) {
  scope = workbenchScopeForFolder(folder);
  const base = defaultScopeFor(scope), home = base.tabs.find(tab => tab.type === "files")!;
  const opened: WorkbenchTab = extra ? createFilesTab(path) : { ...home, filePath: path, title: path, fileTreeVisible: false };
  useWorkspaceStore.setState({
    chats: [], activeChatId: null, newAgentFolder: folder,
    workbenchByScope: { [scope]: { ...base, tabs: extra ? [...base.tabs, opened] : base.tabs.map(tab => tab === home ? opened : tab), activeId: opened.id } },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(TooltipProvider, { children: h(Shown) })));
  return opened;
}
const close = () => document.querySelector<HTMLButtonElement>('[aria-label="Close file"]');

beforeEach(() => { initial = useWorkspaceStore.getState(); resetWorkbenchEditorDirtyForTests(); });
afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined; document.body.innerHTML = "";
  useWorkspaceStore.setState(initial, true);
});

describe("an open file", () => {
  it.each([
    ["Local", "/repo/worktree"],
    ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
    ["on another computer", "remote://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444"],
  ])("closes with the × in its head, and the whole list is there again (%s)", (_placement, folder) => {
    const tab = open(folder, "src/a.ts");
    expect(document.querySelector("[data-file]")).not.toBeNull();
    expect(document.querySelector("[data-tree]")).toBeNull();
    // Before the buttons of the list, so those stay where they were.
    expect([...document.querySelectorAll("[data-file] button")].map(button => button.getAttribute("aria-label")))
      .toEqual(["Close file", "Search files", "Show file tree"]);

    flushSync(() => close()!.click());

    expect(shown()).toMatchObject({ id: tab.id, fixed: true, filePath: undefined });
    expect(document.querySelector("[data-file]")).toBeNull();
    expect(document.querySelector("[data-tree]")).not.toBeNull();
    expect(close()).toBeNull();
    // Its editor keeps unsaved text, as when a tab closes.
    expect(takeWorkbenchEditorClosing(tab.id)).toBe(true);
  });

  it("stays with Escape", () => {
    open("/repo/worktree", "src/a.ts");
    flushSync(() => close()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(shown().filePath).toBe("src/a.ts");
  });

  it("in a tab of its own takes that tab along", () => {
    const tab = open("/repo/worktree", "src/a.ts", true);
    flushSync(() => close()!.click());
    expect(workbench().tabs.map(item => item.id)).not.toContain(tab.id);
  });
});
