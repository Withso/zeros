// @vitest-environment jsdom
import { createElement as h, type ComponentProps } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ViewerMode } from "../../tab-model";
import { FileViewer } from "../file-viewer";

const read = vi.hoisted(() => ({ content: "", kind: "text", encoding: undefined as string | undefined, diff: "" }));
const ready = { loading: false, refreshing: false, error: null, updatedAt: 1 };
vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: (query: { path: string }) => ({ ...ready, data: { kind: read.kind, path: query.path, bytes: 1, content: read.content, encoding: read.encoding } }),
  useWorkspaceFileDiffSnapshot: () => ({ ...ready, data: read.diff }),
  loadWorkspaceFileRead: async () => undefined,
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("@/renderer/features/code-review/use-workspace-review-status", () => ({ useWorkspaceReviewStatus: () => ({ data: undefined }) }));
vi.mock("@/renderer/features/code-review/use-code-review", () => ({ useCodeReview: () => ({ threads: [] }) }));
vi.mock("@/renderer/features/code-review/review-code-view", () => ({
  ReviewDiffView: () => h("div", { "data-testid": "diff" }),
  ReviewSourceView: ({ content }: { content: string }) => h("pre", { "data-testid": "read-only" }, content),
}));
const mounts = vi.hoisted(() => ({ editor: 0, dirty: false }));
vi.mock("../code-editor/source-editor", async () => {
  const { useEffect } = await import("react");
  return {
    SourceEditor: ({ content, editableDiffQuery, onControlsChange }: { content: string; editableDiffQuery?: unknown; onControlsChange?: (controls: unknown) => void }) => {
      useEffect(() => { mounts.editor++; }, []);
      useEffect(() => { onControlsChange?.({ dirty: mounts.dirty, conflicts: null }); }, [content, onControlsChange]);
      return h("pre", { "data-testid": "source", "data-diff": Boolean(editableDiffQuery), tabIndex: 0 }, content);
    },
  };
});

const CSV = "name,n\nAnn,1\n";
const PLACES = [
  ["Local", "/tmp/zeros"],
  ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
] as const;

let root: Root | undefined;
let mode: ViewerMode | undefined;
let props: Partial<ComponentProps<typeof FileViewer>>;

function render() {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FileViewer, {
    tabId: "files-1", active: true, cwd: "/tmp/zeros", path: "data/people.csv", fileEditor: true, workspaceId: "ws", refreshKey: 0,
    viewerMode: mode, onViewerModeChange: (next: ViewerMode) => { mode = next; render(); }, ...props,
  })));
}
function shown() {
  const source = document.querySelector<HTMLElement>("[data-testid='source']");
  return {
    table: document.querySelector("[data-testid='csv-preview']") !== null,
    text: Boolean(source && !source.closest("[inert]")),
    notice: document.querySelector("[data-slot='message-row']")?.textContent ?? null,
    button: document.querySelector("[aria-label='Show code'], [aria-label='Show preview']")?.getAttribute("aria-label") ?? null,
  };
}
const press = (label: string) => flushSync(() => document.querySelector<HTMLButtonElement>(`[aria-label='${label}']`)!.click());

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  read.content = CSV; read.kind = "text"; read.encoding = undefined; read.diff = "";
  mode = undefined; props = {}; mounts.editor = 0; mounts.dirty = false;
});
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a CSV or TSV file in the viewer", () => {
  it.each(PLACES.flatMap(([place, cwd]) => ["data/people.csv", "data/PEOPLE.TSV"].map((path) => [place, path, cwd] as const)))(
    "opens as a table in a %s workspace (%s), and the button shows its text", (_place, path, cwd) => {
      props = { cwd, path };
      render();
      expect(shown()).toEqual({ table: true, text: false, notice: null, button: "Show code" });
      press("Show code");
      expect(shown()).toEqual({ table: false, text: true, notice: null, button: "Show preview" });
      press("Show preview");
      expect(shown()).toMatchObject({ table: true, text: false });
      expect(mounts.editor).toBe(1);
    });

  it("follows ⌘E", () => {
    render();
    flushSync(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", code: "KeyE", metaKey: true })); });
    expect(shown()).toMatchObject({ table: false, text: true });
  });

  it.each(["", "\uFEFF", "\n\n"])("shows the text of an empty file (%j), without a button", (content) => {
    read.content = content;
    render();
    expect(shown()).toEqual({ table: false, text: true, notice: null, button: null });
  });

  it("shows a table where the file can't be edited", () => {
    props = { readOnly: true };
    render();
    expect(shown()).toMatchObject({ table: true, button: "Show code" });
  });

  it.each(PLACES)("in an encoding that can't be read is text with its message, never a table of wrong characters (%s)", (_place, cwd) => {
    read.content = "id;ville\n1;Orl\uFFFDans\n";
    read.encoding = "unknown";
    props = { cwd };
    render();
    expect(shown()).toMatchObject({ table: false, notice: "Read only. Zeros can’t save this file’s encoding.", button: null });
  });

  it("opens in Diff from Changes, with Preview beside it", () => {
    read.diff = "@@ -1 +1 @@\n-a\n+b\n";
    props = { fileEditor: false, diff: true };
    render();
    expect(document.querySelector("[data-testid='diff']")).not.toBeNull();
    expect([...document.querySelectorAll("[role='tab']")].map((tab) => tab.textContent)).toEqual(expect.arrayContaining(["Diff", "Preview", "Edit"]));
    mode = "preview";
    render();
    expect(shown().table).toBe(true);
  });
});

describe("a CSV file with broken quotes", () => {
  const BROKEN = 'name,n\nAnn,"1\n';
  const NOTICE = "Shown as text. The quotes in line 2 don't match.";

  it("is shown as text, with one line that says why", () => {
    read.content = BROKEN;
    render();
    expect(shown()).toEqual({ table: false, text: true, notice: NOTICE, button: "Show preview" });
    press("Show preview");
    expect(shown()).toMatchObject({ table: false, text: true, notice: NOTICE });
  });

  it("is a table again by itself once another program has written the rest", () => {
    render();
    read.content = BROKEN;
    render();
    expect(shown()).toMatchObject({ table: false, notice: NOTICE });
    read.content = CSV;
    render();
    expect(shown()).toEqual({ table: true, text: false, notice: null, button: "Show code" });
    expect(mounts.editor).toBe(1);
  });

  it.each(["with the keyboard in it", "with unsaved edits"])("stays text while it is repaired there, %s, until the table is asked for", async (how) => {
    read.content = BROKEN;
    mounts.dirty = how === "with unsaved edits";
    render();
    await new Promise((resolve) => setTimeout(resolve));
    if (!mounts.dirty) document.querySelector<HTMLElement>("[data-testid='source']")!.focus();
    read.content = CSV;
    render();
    expect(shown()).toEqual({ table: false, text: true, notice: null, button: "Show preview" });
    press("Show preview");
    expect(shown()).toMatchObject({ table: true, button: "Show code" });
    expect(mounts.editor).toBe(1);
  });

  it("says nothing while its text was chosen", () => {
    read.content = BROKEN;
    mode = "edit";
    render();
    expect(shown()).toEqual({ table: false, text: true, notice: null, button: "Show preview" });
  });

  it("says so where the file can't be edited, too", () => {
    read.content = BROKEN;
    props = { readOnly: true };
    render();
    expect(document.querySelector("[data-testid='read-only']")?.textContent).toBe(BROKEN);
    expect(shown().notice).toBe(NOTICE);
  });

  it("doesn't hold back the next file in the same tab", () => {
    read.content = BROKEN;
    render();
    read.content = CSV;
    props = { path: "data/other.csv" };
    render();
    expect(shown().table).toBe(true);
  });
});

describe("Edit file on a card in Changes", () => {
  it.each(PLACES.flatMap(([place, cwd]) => ["data/people.csv", "README.md"].map((path) => [path, place, cwd] as const)))(
    "opens %s in its editable Diff, not in Preview (%s)", (path, _place, cwd) => {
      props = { cwd, path, diffView: true };
      render();
      expect(document.querySelector("[data-testid='source']")?.getAttribute("data-diff")).toBe("true");
      expect(shown()).toMatchObject({ table: false, text: true, button: "Show preview" });
      press("Show preview");
      expect(shown()).toMatchObject({ text: false, button: "Show code" });
    });

  it("leaves Markdown in Preview when it is opened from the files", () => {
    props = { path: "README.md" };
    render();
    expect(shown()).toMatchObject({ text: false, button: "Show code" });
  });
});
