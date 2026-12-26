// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileViewer } from "../file-viewer";
import { getFileEditorPreferences, setFileEditorPreferences } from "../code-editor/editor-preferences";

const ready = { loading: false, refreshing: false, error: null, updatedAt: 1 };
const file = { kind: "text", path: "a.ts", content: "const current = true;" };
let patch: string;
vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => ({ ...ready, data: file }),
  useWorkspaceFileDiffSnapshot: () => ({ ...ready, data: patch }),
  loadWorkspaceFileRead: async () => file,
  loadWorkspaceFileDiff: async () => patch,
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({
  useWorkspaceReviewStatus: () => ({ data: undefined }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperties(Range.prototype, {
  getClientRects: { configurable: true, value: () => [] },
  getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
});
let root: Root;
afterEach(() => {
  act(() => root.unmount());
  setFileEditorPreferences({ diffView: false });
  document.body.replaceChildren();
});

const header = "diff --git a/a.ts b/a.ts\n";
const comparisons = [
  ["too large", header + "x".repeat(8 * 1024 * 1024)],
  ["Binary files", header + "Binary files a/a.ts and b/a.ts differ\n"],
  ["deleted", header + "deleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n"],
  ["needs the whole file", header + "--- a/a.ts\n+++ b/a.ts\n@@ -5 +5 @@\n-old\n+new\n"],
] as const;

describe.each([
  ["Personal Local", "/personal/project"],
  ["organization Local", "/organization/project"],
  ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ["another computer", "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
])("Turn off Diff view on %s", (_, cwd) => {
  it.each([
    ...comparisons.map(([message, data]) => ({ message, data, tab: true, preference: false })),
    { message: "too large", data: comparisons[0][1], tab: true, preference: true },
    { message: "too large", data: comparisons[0][1], tab: false, preference: true },
  ])("opens source for '$message' (tab $tab, preference $preference)", async ({ message, data, tab, preference }) => {
    setFileEditorPreferences({ diffView: preference });
    patch = data;
    const changeMode = vi.fn();
    function Tab() {
      const [diffView, setDiffView] = useState(tab);
      return createElement(FileViewer, {
        tabId: "files-1", active: true, cwd, workspaceId: cwd, path: file.path,
        fileEditor: true, refreshKey: 0, diffView,
        onDiffViewChange: () => setDiffView(false),
        onViewerModeChange: changeMode,
      });
    }
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(Tab)));
    expect(document.body.textContent).toContain(message);
    const button = [...document.querySelectorAll("button")].find(item => item.textContent === "Turn off Diff view")!;
    button.focus();
    await act(async () => button.click());
    const source = document.querySelector('.cm-content[contenteditable="true"]');
    expect(source?.textContent).toBe(file.content);
    expect(document.activeElement).toBe(source);
    expect(changeMode).toHaveBeenCalledWith("edit");
    expect(getFileEditorPreferences().diffView).toBe(false);
  });
});
