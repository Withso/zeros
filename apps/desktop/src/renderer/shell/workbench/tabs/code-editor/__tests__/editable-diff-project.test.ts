// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { publishCloudRepositoryLayouts } from "@/renderer/platform/bridge/cloud-repository-routing";
import { EditableDiffEditor } from "../editable-diff-editor";

const key = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
// As the machine answers for a file of the repository `web`: named from that repository.
const patch = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-before\n+after\n";
vi.mock("../../../../workspace-file-data-cache", async original => ({
  ...await original<object>(),
  useWorkspaceFileDiffSnapshot: () => ({ data: patch, updatedAt: 1, loading: false, refreshing: false, error: null }),
  loadWorkspaceFileDiff: async () => patch,
}));
const drawn = vi.hoisted(() => ({ items: [] as { fileDiff?: { name: string; deletionLines: string[] } }[] }));
vi.mock("@pierre/diffs/react", async original => ({
  ...await original<object>(),
  CodeView: ({ items }: { items: typeof drawn.items }) => { drawn.items = items; return null; },
}));

let root: Root | undefined;
afterEach(() => { if (root) flushSync(() => root!.unmount()); root = undefined; document.body.innerHTML = ""; publishCloudRepositoryLayouts(new Map()); });
it.each([[key, "web/src/app.ts"], [`${key}/web`, "src/app.ts"]])("compares a changed file of a project with its repository's version: %s, %s", (workspaceId, path) => {
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ repository: "withso/api", folder: "api" }, { repository: "withso/web", folder: "web" }] }]]));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const review = { ownerKey: "o", commentsAvailable: false, workspaceCommentsAvailable: false, threads: [], drafts: { subscribe: () => () => {}, getSnapshot: () => 0, version: 0 }, loading: false, error: null, refresh: () => {}, operations: {} };
  flushSync(() => root!.render(h(EditableDiffEditor, { query: { workspaceId, path }, value: "after\n", savedContent: "after\n", isNewFile: false, revision: 0,
    refreshKey: 0, active: true, onChange: () => {}, onSave: () => {}, onTurnOffDiffView: () => {}, scrollMemoryKey: "s", review: review as never })));
  expect(document.body.textContent).not.toContain("deleted");
  expect(drawn.items[0]!.fileDiff).toMatchObject({ name: path, deletionLines: ["before\n"] });
});
