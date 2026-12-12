// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileDiffQuery } from "../../../workspace-file-data-cache";
import { FileViewer } from "../file-viewer";
import { getFileEditorPreferences } from "../code-editor/editor-preferences";

const ready = { loading: false, refreshing: false, error: null, updatedAt: 1 };
vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => ({ ...ready, data: { kind: "text", path: "src/a.ts", content: "a" } }),
  useWorkspaceFileDiffSnapshot: () => ({ ...ready, data: "" }),
  loadWorkspaceFileRead: async () => undefined,
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({
  useWorkspaceReviewStatus: () => ({ data: undefined }),
}));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({
  useCodeReview: () => ({ threads: [] }),
}));
vi.mock("../code-editor/source-editor", () => ({
  SourceEditor: ({ editableDiffQuery }: { editableDiffQuery?: WorkspaceFileDiffQuery }) =>
    h("pre", { "data-testid": "source", "data-diff": editableDiffQuery ? JSON.stringify(editableDiffQuery) : "" }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function editableDiff(cwd: string, diffView: boolean, onDiffViewChange?: () => void): WorkspaceFileDiffQuery | null {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FileViewer, {
    tabId: "files-1", active: true, cwd, path: "src/a.ts", fileEditor: true,
    workspaceId: cwd, diffView, onDiffViewChange, refreshKey: 0,
  })));
  const value = document.querySelector("[data-testid='source']")!.getAttribute("data-diff");
  return value ? JSON.parse(value) as WorkspaceFileDiffQuery : null;
}

describe("a File tab's own Diff view request", () => {
  it.each([
    ["Local", "/tmp/zeros"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("edits the %s file in Diff view while the shared preference stays off", (_placement, cwd) => {
    expect(getFileEditorPreferences().diffView).toBe(false);
    expect(editableDiff(cwd, false)).toBeNull();
    expect(editableDiff(cwd, true)).toMatchObject({ workspaceId: cwd, path: "src/a.ts", diffScope: "all", fullContext: true });
    expect(getFileEditorPreferences().diffView).toBe(false);
  });

  it("shows the request in the Diff view switch, and turning it off hands back to the preference", async () => {
    const cleared = vi.fn();
    editableDiff("/tmp/zeros", true, cleared);
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[aria-label='File options']")!.click();
    });
    const toggle = [...document.querySelectorAll<HTMLButtonElement>("[role='switch']")]
      .find((item) => document.querySelector(`label[for='${item.id}']`)?.textContent?.startsWith("Diff view"))!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(getFileEditorPreferences().diffView).toBe(false);
  });
});
