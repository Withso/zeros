// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  loadChangesDiffData: vi.fn<
    (...args: unknown[]) => Promise<{ message?: string; copyText?: string }>
  >(),
  result: { message: "" },
  setFileViewed: vi.fn(),
  prefetchRead: vi.fn<(cwd: string | undefined, path: string | undefined) => void>(),
}));

vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../workspace-file-data-cache")>()),
  prefetchWorkspaceFileRead: doubles.prefetchRead,
}));

vi.mock("@pierre/diffs/react", async () => {
  const React = await import("react");
  const CodeView = React.forwardRef<any, any>((props, ref) => {
    const records = React.useRef(new Map<string, any>());
    React.useImperativeHandle(ref, () => ({
      scrollTo: () => {},
      getInstance: () => undefined,
      setSelectedLines: () => {},
    }));
    const items = props.items.map((next: any) => {
      const previous = records.current.get(next.id);
      if (!previous || previous.version !== next.version) {
        records.current.set(next.id, next);
      }
      return records.current.get(next.id);
    });
    return React.createElement(
      "div",
      { ref: props.containerRef },
      ...items.map((item: any) =>
        React.createElement(
          React.Fragment,
          { key: item.id },
          React.createElement(
            "div",
            { "data-testid": `diff-item-${item.id}` },
            item.type === "file" ? item.file.contents : "",
          ),
          (item.annotations ?? []).map((annotation: any, index: number) =>
            React.createElement(React.Fragment, { key: index }, props.renderAnnotation?.(annotation, item))),
          props.renderCustomHeader?.(item),
        ),
      ),
    );
  });
  return { CodeView };
});

vi.mock("../changes-diff-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../changes-diff-data")>()),
  changesDiffDataKey: () => "diff-key",
  changesDiffDataWeight: () => 1,
  cachedInitialChangesDiff: (file: { patch: string }) =>
    file.patch
      ? { patch: file.patch }
      : { loading: true, message: "Loading diff…" },
  loadChangesDiffData: doubles.loadChangesDiffData,
  peekChangesDiffData: () => undefined,
  placeholderFileContents: (path: string, contents: string) => ({
    name: path,
    contents,
    lang: "text",
  }),
}));

vi.mock("@/renderer/features/code-review/use-code-review", () => ({
  useCodeReview: () => ({ threads: [] }),
}));
vi.mock("@/renderer/features/code-review/use-inline-review", () => ({
  useInlineReview: () => ({
    annotationsForDiff: () => undefined,
    snapshotFor: () => undefined,
    options: {},
    renderAnnotation: () => null,
    onKeyDown: () => {},
    issue: null,
  }),
}));
vi.mock("@/renderer/features/code-review/review-feedback", () => ({
  ReviewFeedback: () => null,
}));
vi.mock("@/renderer/features/code-review/conflict-navigator", () => ({
  ConflictNavigator: () => null,
}));
vi.mock("@/renderer/features/code-review/merge-conflict-pierre", () => ({
  ConflictAnnotationView: () => null,
  conflictAnnotations: () => [],
  conflictRowsStyle: () => "",
  syncConflictRowsStyle: () => {},
}));
vi.mock("@/renderer/features/agent/composer-editor/file-type-icon", () => ({
  FileTypeIcon: () => null,
}));
vi.mock("@/renderer/shared/theme/use-code-theme", () => ({
  useCodeTheme: () => "dark",
}));
vi.mock("@/renderer/shared/theme/diff-theme", () => ({
  finishDiffRender: () => {},
}));
vi.mock("@/renderer/shared/ui/primitives/icon-button", async () => {
  const React = await import("react");
  return {
    IconButton: ({ children, label, ...props }: any) =>
      React.createElement("button", { ...props, "aria-label": label }, children),
  };
});
vi.mock("@/renderer/shared/ui/primitives", async () => {
  const React = await import("react");
  return {
    ...(await import("@/renderer/shared/ui/primitives/dropdown-menu")),
    Badge: () => null,
    Button: ({ children, ...props }: any) =>
      React.createElement("button", props, children),
    Checkbox: () => null,
    TruncateStart: ({ children }: any) => React.createElement("span", null, children),
    Tooltip: ({ children }: any) =>
      React.createElement(React.Fragment, null, children),
  };
});
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({
  toast: { error: () => {}, success: () => {} },
}));
vi.mock("../tab-status", () => ({ useWorkbenchStatusSource: () => false }));
vi.mock("../../scroll-memory", () => ({
  savedScrollOffset: () => undefined,
  useScrollMemory: () => {},
}));
vi.mock("../diff-style-store", () => ({
  setDiffStyle: () => {},
  useDiffStyle: () => "unified",
}));
vi.mock("../use-viewed-files", () => ({
  hashString: (value: string) => String(value.length),
  isFileViewed: () => false,
  setFileViewed: doubles.setFileViewed,
  useViewedVersion: () => 0,
}));
vi.mock("../changes-diff-options", () => ({
  changesDiffOptions: () => ({}),
  setChangesDiffLoadingState: () => {},
}));
vi.mock("../changes-review-options", () => ({
  changesReviewOptions: () => ({}),
}));
vi.mock("../changes-conflict-accept", () => ({
  acceptCardConflict: () => {},
}));
vi.mock("@/renderer/features/code-review/review-comment-reveal", () => ({
  consumeReviewCommentReveal: () => {},
  useReviewCommentReveal: () => null,
}));

import { ChangesDiffViewer } from "../changes-diff-viewer";
import type { ChangedFile } from "../changes-parse";
import { getFileEditorPreferences } from "../code-editor/editor-preferences";
import { useWorkspaceStore } from "@/renderer/state/store";
import { selectWorkbench } from "@/renderer/state/workspace-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<{ unmount(): void }> = [];
const containers: HTMLElement[] = [];

beforeEach(() => {
  doubles.prefetchRead.mockReset();
  doubles.loadChangesDiffData.mockReset();
  doubles.setFileViewed.mockReset();
  doubles.loadChangesDiffData.mockImplementation(async () => doubles.result);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  containers.splice(0).forEach((container) => container.remove());
});

describe("ChangesDiffViewer cold output-limit placeholder", () => {
  it.each([
    ["Local", "/tmp/zeros"],
    ["Cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
    ["other computer's", "remote://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444"],
  ])("shows the %s size explanation after a cold expanded no-patch load", async (_placement, workspaceId) => {
    const message = "This file is too big to show here.";
    doubles.result = { message };
    const file = {
      path: "rewrite.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    } as ChangedFile;
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(ChangesDiffViewer, {
          active: true,
          files: [file],
          selected: file.path,
          selectionRequest: 1,
          workspaceId,
          cwd: "/tmp/zeros",
          ownerKey: workspaceId,
          refreshKey: 0,
          queryForFile: () => ({}) as never,
          toolbarContainer: null,
        }),
      );
    });
    await act(async () => {
      const loads = doubles.loadChangesDiffData.mock.results.map((result) => {
        if (result.type === "return") return result.value;
        if (result.type === "throw") throw result.value;
        throw new Error("Diff data load did not return a promise.");
      });
      await Promise.all(loads);
    });

    expect(doubles.loadChangesDiffData).toHaveBeenCalledTimes(1);
    expect(doubles.loadChangesDiffData.mock.calls[0]?.[4]).toBe("patch");
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    // A sentence of its own, not a line of code with a number.
    expect(container.querySelector("p")?.textContent).toBe(message);
    expect(container.querySelector('[data-testid="diff-item-rewrite.txt"]')?.textContent).toBe("");
    expect(container.textContent).not.toContain("Loading diff…");
    expect(container.querySelector('[aria-label="Retry rewrite.txt"]')).toBeNull();
  });
});

describe("ChangesDiffViewer view options", () => {
  it("offers Refresh first, with nothing changed too", async () => {
    const onRefresh = vi.fn(), toolbar = document.createElement("div"), container = document.createElement("div");
    document.body.append(toolbar, container);
    containers.push(toolbar, container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(createElement(ChangesDiffViewer, {
        active: true, files: [], selected: null, selectionRequest: 0, workspaceId: "w", cwd: "/repo", ownerKey: "w",
        refreshKey: 0, queryForFile: () => ({}) as never, toolbarContainer: toolbar, onRefresh,
      }));
    });
    await act(async () => {
      toolbar.querySelector('[aria-label="View options"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const items = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
    expect(items.slice(0, 2).map((item) => item.textContent)).toEqual(["Refresh", "Hide whitespace"]);
    await act(async () => items[0]!.click());
    expect(onRefresh).toHaveBeenCalledExactlyOnceWith();
  });
});

describe("ChangesDiffViewer no-patch card", () => {
  it.each([
    ["Local", "/tmp/zeros"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("copies a %s modified file from the full read only when asked", async (_placement, workspaceId) => {
    doubles.loadChangesDiffData.mockImplementation(async (...args) =>
      args[4] === "patch" ? { message: "" } : { copyText: "whole file\n" },
    );
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const file = {
      path: "big.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    } as ChangedFile;
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        createElement(ChangesDiffViewer, {
          active: true,
          files: [file],
          selected: file.path,
          selectionRequest: 1,
          workspaceId,
          cwd: workspaceId,
          ownerKey: workspaceId,
          refreshKey: 0,
          queryForFile: () => ({}) as never,
          toolbarContainer: null,
        }),
      );
    });
    expect(doubles.loadChangesDiffData.mock.calls.map((call) => call[4])).toEqual(["patch"]);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Copy big.txt"]')!.click();
    });

    expect(doubles.loadChangesDiffData.mock.calls.map((call) => call[4])).toEqual([
      "patch",
      "patch",
      undefined,
    ]);
    expect(writeText).toHaveBeenCalledWith("whole file\n");
  });
});

describe("ChangesDiffViewer Edit file", () => {
  const change = (path: string, status: ChangedFile["status"], extra: Partial<ChangedFile> = {}) =>
    ({ path, status, additions: 1, deletions: 0, patch: "", binary: false, ...extra }) as ChangedFile;
  const files = [
    change("src/modified.ts", "modified"),
    change("src/added.ts", "added"),
    change("notes/untracked.md", "untracked"),
    change("src/new-name.ts", "renamed", { oldPath: "src/old-name.ts" }),
    change("src/conflicted.ts", "conflicted"),
    change("src/deleted.ts", "deleted"),
    change("assets/data.bin", "modified", { binary: true }),
    change("assets/logo.png", "added"),
    change("assets/icon.svg", "modified"),
  ];

  async function mount(cwd: string) {
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        createElement(ChangesDiffViewer, {
          active: true,
          files,
          selected: null,
          selectionRequest: 0,
          workspaceId: cwd,
          cwd,
          ownerKey: cwd,
          refreshKey: 0,
          queryForFile: () => ({}) as never,
          toolbarContainer: null,
        }),
      );
    });
    return container;
  }

  const editButton = (container: HTMLElement, path: string) =>
    container.querySelector<HTMLButtonElement>(`[aria-label="Edit ${path}"]`);

  it.each([
    ["Local", "/tmp/zeros"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("offers it on %s cards the File tab can edit, never on a deletion", async (_placement, cwd) => {
    const container = await mount(cwd);
    const editable = files.filter((file) => editButton(container, file.path)).map((file) => file.path);
    expect(editable).toEqual([
      "src/modified.ts",
      "src/added.ts",
      "notes/untracked.md",
      "src/new-name.ts",
      "src/conflicted.ts",
    ]);
    expect(editButton(container, "src/old-name.ts")).toBeNull();
  });

  it.each([
    ["Local", "/tmp/zeros"],
    ["cloud", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"],
  ])("opens the %s file in the File tab with Diff view on, leaving the preference", async (_placement, cwd) => {
    const container = await mount(cwd);
    const button = editButton(container, "src/new-name.ts")!;
    act(() => button.focus());
    expect(doubles.prefetchRead).toHaveBeenCalledWith(cwd, "src/new-name.ts");
    const preferenceBefore = getFileEditorPreferences().diffView;

    act(() => button.click());

    const workbench = selectWorkbench(useWorkspaceStore.getState());
    const opened = workbench.tabs.find((tab) => tab.id === workbench.activeId);
    expect(opened).toMatchObject({ type: "files", filePath: "src/new-name.ts", diffView: true });
    expect(getFileEditorPreferences().diffView).toBe(preferenceBefore);
    expect(preferenceBefore).toBe(false);
  });
});

describe("ChangesDiffViewer Viewed shortcut", () => {
  const files = ["a.ts", "b.ts", "c.ts"].map((path) => ({
    path,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: `patch ${path}`,
    binary: false,
  })) as ChangedFile[];

  function renderStream(workspaceId: string, active: boolean) {
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(
        createElement(ChangesDiffViewer, {
          active,
          files,
          selected: null,
          selectionRequest: 0,
          workspaceId,
          cwd: "/tmp/zeros",
          ownerKey: workspaceId,
          refreshKey: 0,
          queryForFile: () => ({}) as never,
          toolbarContainer: null,
        }),
      );
    });
    // a.ts scrolled past, b.ts's sticky header at the top, c.ts below.
    const tops: Record<string, number> = { "a.ts": -400, "b.ts": 0, "c.ts": 300 };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const top = tops[this.dataset.filePath ?? ""] ?? 0;
        const height = this.dataset.filePath ? 28 : 500;
        return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON() {} } as DOMRect;
      },
    );
  }

  function press(target: EventTarget, init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code: "KeyV", key: "v", ...init });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  it.each([
    ["Local", "/tmp/zeros"],
    [
      "Cloud",
      "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    ],
  ])("toggles the %s file on screen from a focused text field", (_placement, workspaceId) => {
    renderStream(workspaceId, true);
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.focus();
    const event = press(composer, { metaKey: true, altKey: true });
    composer.remove();
    expect(event.defaultPrevented).toBe(true);
    expect(doubles.setFileViewed).toHaveBeenCalledTimes(1);
    expect(doubles.setFileViewed).toHaveBeenCalledWith(workspaceId, "b.ts", true, "10");
  });

  it("leaves paste and inactive viewers alone", () => {
    renderStream("/tmp/zeros", false);
    expect(press(window, { metaKey: true, altKey: true }).defaultPrevented).toBe(false);
    act(() => roots.splice(0).forEach((root) => root.unmount()));
    renderStream("/tmp/zeros", true);
    expect(press(window, { metaKey: true }).defaultPrevented).toBe(false);
    expect(press(window, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(doubles.setFileViewed).not.toHaveBeenCalled();
  });
});
