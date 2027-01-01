// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileDiffQuery } from "../../../workspace-file-data-cache";
import { FileViewer } from "../file-viewer";
import { getFileEditorPreferences, setFileEditorPreferences } from "../code-editor/editor-preferences";
import { getDiffStyle, setDiffStyle } from "../diff-style-store";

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
const reviewOptions = vi.hoisted(() => [] as { comments?: boolean }[]);
vi.mock("@/renderer/features/code-review/use-code-review", () => ({
  useCodeReview: (options: { comments?: boolean }) => {
    reviewOptions.push(options);
    return { threads: [] };
  },
}));
vi.mock("../code-editor/source-editor", () => ({
  SourceEditor: ({ editableDiffQuery, diffStyle }: { editableDiffQuery?: WorkspaceFileDiffQuery; diffStyle?: string }) =>
    h("pre", { "data-testid": "source", "data-diff": editableDiffQuery ? JSON.stringify(editableDiffQuery) : "", "data-diff-style": diffStyle }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  setDiffStyle("unified");
  setFileEditorPreferences({ diffView: false });
  reviewOptions.length = 0;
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

const diffViewSwitch = () => [...document.querySelectorAll<HTMLButtonElement>("[role='switch']")]
  .find((item) => document.querySelector(`label[for='${item.id}']`)?.textContent?.startsWith("Diff view"))!;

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
    const toggle = diffViewSwitch();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(getFileEditorPreferences().diffView).toBe(false);
  });
});

// Another computer sends only the changed lines, never the whole old file that Diff view needs.
describe("a file on another computer", () => {
  const cwd = "remote://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

  it.each([
    ["its Changes card asks for Diff view", true, false],
    ["Diff view is on for every file", false, true],
  ])("opens as source when %s", (_reason, asked, preferred) => {
    setFileEditorPreferences({ diffView: preferred });
    expect(editableDiff(cwd, asked)).toBeNull();
    expect(document.querySelector("[aria-label='Diff layout']")).toBeNull();
    expect(reviewOptions.at(-1)?.comments).toBe(false);
    expect(getFileEditorPreferences().diffView).toBe(preferred);
  });

  it("greys out the Diff view switch", async () => {
    editableDiff(cwd, true);
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[aria-label='File options']")!.click();
    });
    expect(diffViewSwitch().disabled).toBe(true);
    expect(diffViewSwitch().getAttribute("aria-checked")).toBe("false");
  });
});

describe("the editable Diff view's layout and comments", () => {
  const layoutTabs = () => document.querySelector("[aria-label='Diff layout']");
  const sourceStyle = () => document.querySelector("[data-testid='source']")!.getAttribute("data-diff-style");

  it.each([
    ["Local", "/tmp/zeros"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("offers the shared unified/split switch only in %s Diff view", async (_placement, cwd) => {
    editableDiff(cwd, false);
    expect(layoutTabs()).toBeNull();
    editableDiff(cwd, true);
    expect(layoutTabs()).not.toBeNull();
    expect(sourceStyle()).toBe("unified");
    await act(async () => {
      const split = document.querySelector<HTMLElement>("[role='tab'][aria-label='Split view']")!;
      split.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      split.click();
    });
    expect(getDiffStyle()).toBe("split");
    expect(sourceStyle()).toBe("split");
  });

  it("hosts review comments in Files only while Diff view is on", () => {
    editableDiff("/tmp/zeros", false);
    expect(reviewOptions.at(-1)?.comments).toBe(false);
    editableDiff("/tmp/zeros", true);
    expect(reviewOptions.at(-1)?.comments).toBe(true);
  });
});
