// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { selectActiveFolder, useWorkspaceStore } from "../../../state/store";
import { TooltipProvider } from "../../../shared/ui/primitives";
import { createChangesTab } from "../tab-model";
import { WorkbenchNewTabMenu } from "../new-tab-menu";
import { ChangesWorkbenchSurface } from "../tabs/changes-surface";

const seen = vi.hoisted(() => ({ fileList: [] as Array<string | undefined>, refresh: [] as Array<string | undefined>, review: [] as Array<string | undefined>,
  refreshed: [] as Array<string | undefined>, workspace: [] as object[] }));

vi.mock("../../use-workspace-file-list-scope", () => ({
  useWorkspaceFileListScope: (cwd: string | undefined) => { seen.fileList.push(cwd); return { key: null, live: false, canLoad: () => false }; },
}));
vi.mock("../../use-git-refresh-key", () => ({
  useGitRefreshKey: (cwd: string | undefined) => { seen.refresh.push(cwd); return 0; },
  triggerGitRefresh: (cwd: string | undefined) => { seen.refreshed.push(cwd); },
}));
vi.mock("../tabs/changes-diff-viewer", () => ({
  ChangesDiffViewer: ({ onRefresh }: { onRefresh?: () => void }) => h("button", { "aria-label": "Refresh", onClick: onRefresh }),
}));
vi.mock("@/renderer/features/code-review/use-github-review", () => ({
  useGithubReview: ({ cwd }: { cwd?: string }) => { seen.review.push(cwd); return { source: undefined, refresh: async () => {} }; },
}));
vi.mock("@/renderer/state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace: seen.workspace.at(-1) ?? null, repositoryWorkspace: seen.workspace.at(-1) ?? null, project: null }),
}));
vi.mock("../../../state/use-active-workspace", () => ({
  useActiveWorkspace: () => ({ workspace: seen.workspace.at(-1) ?? null, repositoryWorkspace: seen.workspace.at(-1) ?? null, project: null }),
}));

const target = (workspaceId: string) => ({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId });
const A = target("22222222-2222-4222-8222-222222222222"), B = target("33333333-3333-4333-8333-333333333333");
const folderA = cloudWorkspaceKey(A), folderB = cloudWorkspaceKey(B);
let root: Root | undefined;
let initial: ReturnType<typeof useWorkspaceStore.getState>;

function render(element: ReturnType<typeof h>) {
  for (const list of Object.values(seen)) if (list !== seen.workspace) list.length = 0;
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(element));
}

/** A → B → A, where the return to A has A's cloud chat active before its row loads and B's new-agent folder lingers. */
function* aToBToA() {
  const chatA = { ...initial.chats[0], id: cloudScopedId(A, "chat-a"), folder: folderA } as (typeof initial.chats)[number];
  useWorkspaceStore.setState({ chats: [chatA], activeChatId: chatA.id, newAgentFolder: null });
  yield folderA;
  useWorkspaceStore.setState({ activeChatId: null, newAgentFolder: folderB });
  yield folderB;
  useWorkspaceStore.setState({ chats: [], activeChatId: cloudScopedId(A, "chat-a2"), newAgentFolder: folderB });
  yield folderA;
}

beforeEach(() => { initial = useWorkspaceStore.getState(); });
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; document.body.innerHTML = "";
  seen.workspace.length = 0;
  useWorkspaceStore.setState(initial, true);
});

describe("workbench surfaces read the workspace that owns their scope", () => {
  it("the + menu's file list across A → B → A", () => {
    for (const owner of aToBToA()) {
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(owner);
      render(h(WorkbenchNewTabMenu, { terminalFolder: owner, scope: owner }));
      expect(seen.fileList.at(-1)).toBe(owner);
    }
  });

  it("the Changes surface's refresh and review across A → B → A", () => {
    const tab = createChangesTab();
    for (const owner of aToBToA()) {
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(owner);
      render(h(ChangesWorkbenchSurface, { tab, active: true, scope: owner }));
      expect([seen.refresh.at(-1), seen.review.at(-1)]).toEqual([owner, owner]);
    }
  });

  it("Refresh in Changes reads the workspace on screen", () => {
    for (const owner of aToBToA()) {
      // One repository of several has a key of its own; what shows its files follows the workspace's.
      seen.workspace.push({ id: `${owner}/web`, path: `${owner}/web`, repoRoot: `${owner}/web`, repoSlug: "web", placement: "cloud", branch: "zeros/w-1", baseBranch: "main" });
      render(h(TooltipProvider, { children: h(ChangesWorkbenchSurface, { tab: createChangesTab(), active: true, scope: owner }) }));
      flushSync(() => document.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!.click());
      expect(seen.refreshed).toEqual([owner]);
    }
  });
});
