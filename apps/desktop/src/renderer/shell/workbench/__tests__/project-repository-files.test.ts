// A project of several repositories: the chat, Files and the side tabs count paths from the project folder, Changes and
// Review from one repository. Every jump between them has to land on the same file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCloudRepositoryLayouts } from "@/renderer/platform/bridge/cloud-repository-routing";
import type { TurnInfo } from "@/renderer/platform/turns";
import { revealReviewComment } from "@/renderer/features/code-review/review-comment-open";
import * as reveal from "@/renderer/features/code-review/review-comment-reveal";
import { useWorkspaceStore } from "@/renderer/state/store";
import * as workspaces from "@/renderer/state/use-projects";
import { inWorkspaceFolder } from "@/renderer/state/workspace-repositories";
import { openFilePill } from "../file-pill-navigation";
import { openTurnChanges } from "../open-turn-changes";
import { createChangesTab, createEmptyFilesTab } from "../tab-model";
import { getChangesFilter, resetChangesFilterForTests } from "../tabs/changes-filter-store";
import { changesSnapshotKey, readChangesSections } from "../tabs/changes-snapshot-cache";
import { openDirectFileTab } from "../use-open-file";

const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const [api, web] = [`${project}/api`, `${project}/web`];
const repository = (folder: string, baseBranch: string) => ({ repository: `withso/${folder}`, folder, target: `${project}/${folder}`, branch: "work", baseBranch,
  prNumber: null, prState: null, prUrl: null });
const initial = useWorkspaceStore.getState();
const changes = createChangesTab(), files = createEmptyFilesTab();
beforeEach(() => {
  publishCloudRepositoryLayouts(new Map([[project, { repositories: [{ repository: "withso/api", folder: "api" }, { repository: "withso/web", folder: "web" }] }]]));
  vi.spyOn(workspaces, "peekLiveWorkspaceUnion").mockReturnValue([{ id: project, path: project, baseBranch: "main",
    repositories: [repository("api", "main"), repository("web", "develop")] }] as never);
  useWorkspaceStore.setState({ activeChatId: null, activePage: "workspace", newAgentFolder: project,
    workbenchByScope: { [project]: { tabs: [files, changes], activeId: files.id, recentBrowsers: [] } } });
});
afterEach(() => { useWorkspaceStore.setState(initial, true); publishCloudRepositoryLayouts(new Map()); resetChangesFilterForTests(); vi.restoreAllMocks(); });

const shown = () => {
  const state = useWorkspaceStore.getState();
  expect(Object.keys(state.workbenchByScope)).toEqual([project]);
  const scope = state.workbenchByScope[project]!, tab = scope.tabs.find(item => item.id === scope.activeId)!;
  return { type: tab.type, path: tab.filePath, repository: state.currentRepositoryByWorkspace[project] };
};

it("counts one repository's file from the project folder, and leaves every other folder alone", () => {
  expect(inWorkspaceFolder(web, "src/app.ts")).toEqual({ folder: project, path: "web/src/app.ts" });
  for (const folder of [project, `${project}/docs`, "/repo/ws", "/repo/ws/web"])
    expect(inWorkspaceFolder(folder, "src/app.ts")).toEqual({ folder, path: "src/app.ts" });
});

describe("from Changes and Review to Files", () => {
  it("opens the file in the workspace's own tabs, with its repository's folder", () => {
    openDirectFileTab(web, "README.md");
    expect(shown()).toMatchObject({ type: "files", path: "web/README.md" });
    openDirectFileTab(project, "api/README.md");
    expect(shown()).toMatchObject({ type: "files", path: "api/README.md" });
  });
});

describe("from the chat to Changes", () => {
  it("shows a changed file in its repository", () => {
    openFilePill(project, "web/src/app.ts", "changes");
    expect(shown()).toEqual({ type: "changes", path: "src/app.ts", repository: "withso/web" });
    openFilePill(project, "api/main.go", "changes");
    expect(shown()).toEqual({ type: "changes", path: "main.go", repository: "withso/api" });
    // As a file it keeps its place in the project folder.
    openFilePill(project, "web/src/app.ts");
    expect(shown()).toMatchObject({ type: "files", path: "web/src/app.ts" });
  });

  it("shows a turn's changes in the repository of the clicked file, and has the others ready", () => {
    const chatId = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat";
    const turn: TurnInfo = { chatId, turnId: "t1", workspaceId: project, folder: project, agentId: "codex", ord: 1, summary: "", startedAt: 1, endedAt: 2,
      status: "completed", stopReason: "end_turn", preSnapshot: "a", postSnapshot: "b", files: [
        { path: "notes.md", status: "added", additions: 1, deletions: 0 },
        { path: "api/main.go", status: "modified", additions: 1, deletions: 0 }, { path: "web/src/app.ts", status: "added", additions: 3, deletions: 0 }] };
    const history = { kind: "turn-range", from: { chatId, turnId: "t1" }, to: { chatId, turnId: "t1" } };
    openTurnChanges(turn, "web/src/app.ts");
    expect(shown()).toEqual({ type: "changes", path: "src/app.ts", repository: "withso/web" });
    for (const [target, base, path] of [[web, "develop", "src/app.ts"], [api, "main", "main.go"]] as const) {
      expect(getChangesFilter(target).scope).toEqual(history);
      expect(readChangesSections(changesSnapshotKey(target, history as never, base))?.[0]?.files.map(file => file.path)).toEqual([path]);
    }
    openTurnChanges(turn);
    expect(shown()).toEqual({ type: "changes", path: "main.go", repository: "withso/api" });
  });

  it("opens a pull request comment in its repository, from Review and from the chat", () => {
    const ask = vi.spyOn(reveal, "requestReviewCommentReveal").mockImplementation(() => {});
    const comment = { key: "c1", path: "src/app.ts", line: 4, url: "https://github.com/withso/web/pull/7#discussion_r1" } as never;
    for (const folder of [web, project]) {
      useWorkspaceStore.getState().dispatch({ type: "SET_CURRENT_REPOSITORY", workspaceId: project, repository: "withso/api" });
      expect(revealReviewComment(folder, comment)).toBe(true);
      expect(shown()).toEqual({ type: "changes", path: "src/app.ts", repository: "withso/web" });
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ owner: web, path: "src/app.ts" }));
    }
  });
});
