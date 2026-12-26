import { afterEach, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ content: "one" }));
vi.mock("../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn(), notifyWorkspacesChangedForIds: vi.fn() }));
vi.mock("../../platform/files", async original => ({ ...await original<object>(),
  readWorkspaceFile: async (_cwd: string, path: string) => ({ kind: "text", path, bytes: 3, content: disk.content }) }));
import { publishCloudRepositoryLayouts } from "../../platform/bridge/cloud-repository-routing";
import { resetGitRefreshKeysForTests, subscribeGitRefreshForTests, triggerGitRefreshForWorkspaceIdsForTests } from "../use-git-refresh-key";
import { loadWorkspaceFileRead, resetWorkspaceFileDataCacheForTests } from "../workspace-file-data-cache";

const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", web = `${project}/web`;
afterEach(() => { publishCloudRepositoryLayouts(new Map()); resetGitRefreshKeysForTests(); resetWorkspaceFileDataCacheForTests(); });

it("reads a file of one repository again once its machine reports a change", async () => {
  publishCloudRepositoryLayouts(new Map([[project, { repositories: [{ repository: "withso/api", folder: "api" }, { repository: "withso/web", folder: "web" }] }]]));
  const read = async () => (await loadWorkspaceFileRead({ cwd: web, path: "home/detail.html" }, { maxAgeMs: 15_000 })).content;
  // Changes stands on the project folder and shows this repository.
  const stop = subscribeGitRefreshForTests(project, () => {}, web);
  expect(await read()).toBe("one");
  disk.content = "two";
  expect(await read()).toBe("one");
  triggerGitRefreshForWorkspaceIdsForTests([project]);
  expect(await read()).toBe("two");
  stop();
});
