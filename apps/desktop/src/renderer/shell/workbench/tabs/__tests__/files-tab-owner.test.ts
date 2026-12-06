// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey } from "../../../../platform/bridge/cloud-workspace-key";
import { selectActiveFolder, useWorkspaceStore } from "../../../../state/store";
import { createFilesTab } from "../../tab-model";
import { FilesTab } from "../files-tab";

const seen = vi.hoisted(() => ({ viewer: [] as Array<{ cwd?: string; path: string }>, tree: [] as Array<string | undefined> }));

vi.mock("../file-viewer", () => ({
  FileViewer: (props: { cwd?: string; path: string; bodyTrailing?: unknown }) => {
    seen.viewer.push({ cwd: props.cwd, path: props.path });
    return props.bodyTrailing ?? null;
  },
}));
vi.mock("../file-group-viewer", () => ({ FileGroupViewer: () => null }));
vi.mock("../workspace-file-tree", () => ({
  WorkspaceFileTree: (props: { cwd?: string }) => { seen.tree.push(props.cwd); return null; },
}));
vi.mock("../design-files-pane", () => ({ DesignFilesPane: () => null, useHasDesignSection: () => false }));
vi.mock("../files-search-sidebar", () => ({ FilesSearchSidebar: () => null }));
vi.mock("../working-directories-panel", () => ({ WorkingDirectoriesPanel: () => null, canPickWorkingDirectories: () => false }));
vi.mock("../working-directories-cache", () => ({ prefetchWorkingDirectories: () => {} }));
vi.mock("../../../use-git-refresh-key", () => ({ useGitRefreshKey: () => 0 }));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: null }) }));
vi.mock("@/renderer/state/use-active-workspace", () => ({ useActiveWorkspace: () => ({ workspace: null, project: null }) }));
vi.mock("../../use-open-file", () => ({ useOpenFileInWorkbench: () => () => {} }));

const target = (workspaceId: string) => ({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId });
const A = target("22222222-2222-4222-8222-222222222222"), B = target("33333333-3333-4333-8333-333333333333");
const folderA = cloudWorkspaceKey(A), folderB = cloudWorkspaceKey(B);
let root: Root | undefined;
let initial: ReturnType<typeof useWorkspaceStore.getState>;

function show(path: string) {
  seen.viewer.length = 0; seen.tree.length = 0;
  const tab = { ...createFilesTab(path), fileTreeVisible: true };
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FilesTab, { tab, active: true, scope: selectActiveFolder(useWorkspaceStore.getState()) ?? undefined })));
  return { viewer: seen.viewer.at(-1), tree: seen.tree.at(-1) };
}

beforeEach(() => { initial = useWorkspaceStore.getState(); });
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; document.body.innerHTML = "";
  useWorkspaceStore.setState(initial, true);
});

describe("a Files tab's editor and tree", () => {
  it("read the workspace that owns the tab across A → B → A", () => {
    // A: its chat row is loaded.
    const chatA = { ...initial.chats[0], id: cloudScopedId(A, "chat-a"), folder: folderA } as (typeof initial.chats)[number];
    useWorkspaceStore.setState({ chats: [chatA], activeChatId: chatA.id, newAgentFolder: null });
    expect(show("src/a.ts")).toEqual({ viewer: { cwd: folderA, path: "src/a.ts" }, tree: folderA });

    // B: the user was sent to B's new-agent surface.
    useWorkspaceStore.setState({ activeChatId: null, newAgentFolder: folderB });
    expect(show("tools/todo/tests/store.test.ts")).toEqual({ viewer: { cwd: folderB, path: "tools/todo/tests/store.test.ts" }, tree: folderB });

    // Back to A: A's chat is active but its row is not loaded yet while B's surface folder lingers. The workbench
    // shows A's tabs (its scope resolves from the chat id), so the editor and tree must read A, not B.
    useWorkspaceStore.setState({ chats: [], activeChatId: cloudScopedId(A, "chat-a2"), newAgentFolder: folderB });
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(folderA);
    expect(show("src/a.ts")).toEqual({ viewer: { cwd: folderA, path: "src/a.ts" }, tree: folderA });
  });

  it("read the workspace the workbench resolves when no chat is live yet", () => {
    useWorkspaceStore.setState({ chats: [], activeChatId: null, newAgentFolder: null, lastWorkspaceFolder: folderA });
    expect(show("src/a.ts")).toEqual({ viewer: { cwd: folderA, path: "src/a.ts" }, tree: folderA });
  });
});
