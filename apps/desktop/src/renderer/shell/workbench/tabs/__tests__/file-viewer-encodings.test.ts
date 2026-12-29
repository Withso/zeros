// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileViewer } from "../file-viewer";
import { setFileEditorPreferences } from "../code-editor/editor-preferences";

const ready = { loading: false, refreshing: false, error: null, updatedAt: 1 };
const read = vi.hoisted(() => ({ data: {} as Record<string, unknown>, comments: undefined as boolean | undefined }));
vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => ({ ...ready, data: { kind: "text", path: "fr.properties", bytes: 4, ...read.data } }),
  useWorkspaceFileDiffSnapshot: () => ({ ...ready, data: "diff --git a/fr.properties b/fr.properties\n@@ -1 +1 @@\n-a\n+b\n" }),
  loadWorkspaceFileRead: async () => undefined,
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: undefined }) }));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({
  useCodeReview: (options: { comments?: boolean }) => { read.comments = options.comments; return { threads: [] }; },
}));
vi.mock("../code-editor/source-editor", () => ({
  SourceEditor: ({ encoding, content }: { encoding?: string; content: string }) => h("pre", { "data-testid": "editor", "data-encoding": encoding }, content),
}));
vi.mock("../code-editor", () => ({
  CodeEditor: ({ readOnly, value }: { readOnly?: boolean; value: string }) => h("pre", { "data-testid": "source", "data-read-only": readOnly }, value),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  setFileEditorPreferences({ diffView: false });
  if (root) flushSync(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function show(cwd: string, data: Record<string, unknown>, props: Record<string, unknown> = {}) {
  read.data = data;
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FileViewer, { tabId: "files-1", active: true, cwd, path: "fr.properties", fileEditor: true, workspaceId: cwd, refreshKey: 0, ...props })));
}
const header = () => document.querySelector("[data-testid='files-viewer-header']")!;
const editor = () => document.querySelector("[data-testid='editor']");
const source = () => document.querySelector("[data-testid='source']");
const NOTE = "Read only. Zeros can’t save this file’s encoding.";

describe.each([
  ["Local", "/tmp/zeros"],
  ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
])("a %s file's encoding", (_placement, cwd) => {
  it("stands beside the name only when it isn't UTF-8", () => {
    show(cwd, { content: "café", encoding: "windows-1252" });
    expect(document.querySelector("[data-testid='file-path-actions']")!.textContent).toBe("fr.propertiesWindows-1252");
    expect(editor()!.getAttribute("data-encoding")).toBe("windows-1252");
    expect(header().querySelector("[aria-label='File options']")).not.toBeNull();
    for (const encoding of [undefined, "utf-8"]) {
      show(cwd, { content: "café", encoding });
      expect(document.querySelector("[data-testid='file-path-actions']")!.textContent).toBe("fr.properties");
      expect(editor()).not.toBeNull();
    }
    expect(document.body.textContent).not.toContain(NOTE);
  });

  it("makes the file read only when Zeros doesn't know it, and says so once", () => {
    show(cwd, { content: "caf\ufffd", encoding: "unknown" }, { discardable: true });
    expect(document.querySelector("[data-testid='file-path-actions']")!.textContent).toBe("fr.properties");
    expect([...document.querySelectorAll("[data-slot='message-row']")].map(row => [row.textContent, row.getAttribute("data-tone")])).toEqual([[NOTE, "neutral"]]);
    expect(source()!.getAttribute("data-read-only")).toBe("true");
    expect(source()!.textContent).toBe("caf\ufffd");
    expect(editor()).toBeNull();
    expect(header().querySelector("[aria-label='File options']")).toBeNull();
    // Git still has the file as it was, so discarding its changes stays possible.
    expect(header().querySelector("[aria-label='Discard changes']")).not.toBeNull();
  });

  it("greys out Diff view without a word, and shows the source even when Diff view is on", async () => {
    setFileEditorPreferences({ diffView: true });
    show(cwd, { content: "café", encoding: "windows-1252" });
    expect(document.querySelector("[aria-label='Diff layout']")).toBeNull();
    expect(header().textContent).not.toContain("Viewed");
    expect(read.comments).toBe(false);
    await act(async () => header().querySelector<HTMLButtonElement>("[aria-label='File options']")!.click());
    const row = (label: string) => [...document.querySelectorAll("label")].find(item => item.textContent?.startsWith(label))!;
    const toggle = (label: string) => document.getElementById(row(label).htmlFor) as HTMLButtonElement;
    expect(row("Diff view").textContent).toBe("Diff view");
    expect(toggle("Diff view").disabled).toBe(true);
    expect(toggle("Git blame").disabled).toBe(false);
    show(cwd, { content: "café" });
    expect(document.querySelector("[aria-label='Diff layout']")).not.toBeNull();
    expect(toggle("Diff view").disabled).toBe(false);
  });
});
