// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileViewer } from "../file-viewer";
import { isFileViewed, publishChanges, setFileViewed } from "../use-viewed-files";

const ready = { loading: false, refreshing: false, error: null, updatedAt: 1 };
const PATCH = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
const mocks = vi.hoisted(() => ({ patch: "", encoding: undefined as string | undefined, openFile: vi.fn() }));
vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => ({ ...ready, data: { kind: "text", path: "src/a.ts", bytes: 1, content: "b", encoding: mocks.encoding } }),
  useWorkspaceFileDiffSnapshot: () => ({ ...ready, data: mocks.patch }),
  loadWorkspaceFileRead: async () => undefined,
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("../../use-open-file", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../use-open-file")>(),
  useOpenFileInWorkbench: () => mocks.openFile,
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: undefined }) }));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({ useCodeReview: () => ({ threads: [] }) }));
vi.mock("../code-editor/source-editor", () => ({ SourceEditor: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
beforeEach(() => { mocks.patch = PATCH; mocks.encoding = undefined; mocks.openFile.mockClear(); });
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

describe.each([
  ["Local", "/tmp/zeros"],
  ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
])("Viewed on a %s File tab", (_placement, cwd) => {
  beforeEach(() => {
    publishChanges(cwd, [{ path: "src/a.ts", hash: "1" }, { path: "src/b.ts", hash: "2" }], true);
    setFileViewed(cwd, "src/a.ts", false);
  });
  const show = (diffView: boolean, onOpenPath?: () => void) => {
    root ??= createRoot(document.body.appendChild(document.createElement("div")));
    act(() => root!.render(h(FileViewer, { tabId: "files-1", active: true, cwd, path: "src/a.ts", fileEditor: true, workspaceId: cwd, diffView, onOpenPath, refreshKey: 0 })));
  };
  const checkbox = () => [...document.querySelectorAll<HTMLInputElement>("[data-testid='files-viewer-header'] label")]
    .find(label => label.textContent === "Viewed")?.querySelector("input");
  const pressKeys = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, altKey: true, bubbles: true, cancelable: true })); });

  it("is offered only beside a diff, and its key works only there", () => {
    const withoutDiff = [
      () => show(false),
      () => { mocks.patch = ""; show(true); },
      // Git has no readable diff of a file that isn't UTF-8.
      () => { mocks.patch = PATCH; mocks.encoding = "windows-1252"; show(true); },
    ];
    for (const open of withoutDiff) {
      open();
      expect(checkbox()).toBeUndefined();
      pressKeys();
      expect(isFileViewed(cwd, "src/a.ts")).toBe(false);
    }
    mocks.encoding = undefined;
    show(true);
    expect(checkbox()!.checked).toBe(false);
    pressKeys();
    expect(isFileViewed(cwd, "src/a.ts")).toBe(true);
    expect(checkbox()!.checked).toBe(true);
  });

  it("keeps a File tab on the file, and only the Changes host walks on", () => {
    show(true);
    act(() => checkbox()!.click());
    expect(isFileViewed(cwd, "src/a.ts")).toBe(true);
    expect(mocks.openFile).not.toHaveBeenCalled();
    act(() => checkbox()!.click());
    expect(isFileViewed(cwd, "src/a.ts")).toBe(false);
    const walkOn = vi.fn();
    show(true, walkOn);
    act(() => checkbox()!.click());
    expect(walkOn).toHaveBeenCalledExactlyOnceWith("src/b.ts", expect.anything());
    expect(mocks.openFile).not.toHaveBeenCalled();
  });
});
