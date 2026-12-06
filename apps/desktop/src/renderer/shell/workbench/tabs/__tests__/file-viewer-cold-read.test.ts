// @vitest-environment jsdom
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AsyncCacheSnapshot } from "../../../../shared/lib/keyed-async-cache";
import { FileViewer } from "../file-viewer";

const read = vi.hoisted(() => ({
  snapshot: { data: undefined, loading: false, refreshing: false, error: null, updatedAt: 0 } as AsyncCacheSnapshot<unknown>,
  load: vi.fn(async () => undefined),
}));

vi.mock("../../../workspace-file-data-cache", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../workspace-file-data-cache")>(),
  useWorkspaceFileReadSnapshot: () => read.snapshot,
  useWorkspaceFileDiffSnapshot: () => ({ data: undefined, loading: false, refreshing: false, error: null, updatedAt: 0 }),
  loadWorkspaceFileRead: read.load,
  loadWorkspaceFileDiff: async () => "",
}));
vi.mock("../code-editor/source-editor", () => ({
  SourceEditor: ({ content }: { content: string }) => h("pre", { "data-testid": "source" }, content),
}));

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
let root: Root | undefined;

function show(snapshot: Partial<AsyncCacheSnapshot<unknown>>, path = "README.md") {
  read.snapshot = { data: undefined, loading: false, refreshing: false, error: null, updatedAt: 0, ...snapshot } as AsyncCacheSnapshot<unknown>;
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(h(FileViewer, { tabId: "files-1", active: true, cwd: cloud, path, workspaceId: null, refreshKey: 0 })));
  const body = document.querySelector<HTMLElement>("[data-testid='files-viewer-body']")!;
  return {
    busy: body.getAttribute("aria-busy"),
    skeletonRows: body.querySelectorAll("[data-slot='skeleton']").length,
    hiddenSkeleton: [...body.querySelectorAll("[data-slot='skeleton']")].every(row => row.closest("[aria-hidden='true']") !== null),
    source: body.querySelector("[data-testid='source']")?.textContent ?? null,
  };
}

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = undefined; document.body.innerHTML = "";
});

describe("the Files editor on a cold read", () => {
  it("shows the static skeleton, busy, until the file arrives", () => {
    const cold = show({ loading: true });
    expect(cold.busy).toBe("true");
    expect(cold.skeletonRows).toBeGreaterThan(0);
    expect(cold.hiddenSkeleton).toBe(true);
    expect(cold.source).toBeNull();
    // Its rows are the editor's line boxes under its top inset (code-editor/theme.ts), each bar centred in one.
    const skeleton = document.querySelector<HTMLElement>("[data-testid='files-viewer-skeleton']")!;
    expect([skeleton.style.paddingTop, skeleton.style.fontSize]).toEqual(["12px", "12px"]);
    expect([...skeleton.children].map(row => (row as HTMLElement).style.height)).toEqual(Array(8).fill("1.6em"));

    const loaded = show({ data: { kind: "text", path: "README.md", content: "# hello" } });
    expect(loaded).toMatchObject({ busy: null, skeletonRows: 0, source: "# hello" });
  });

  it("shows the skeleton before its read has started", () => {
    const idle = show({});
    expect(idle.busy).toBe("true");
    expect(idle.skeletonRows).toBeGreaterThan(0);
  });

  it("keeps the confirmed file during revalidation", () => {
    expect(show({ data: { kind: "text", path: "README.md", content: "# hello" }, refreshing: true }))
      .toMatchObject({ busy: null, skeletonRows: 0, source: "# hello" });
  });

  it("treats another path's snapshot as cold, never as this file", () => {
    expect(show({ data: { kind: "text", path: "other.md", content: "other" }, loading: true }, "README.md"))
      .toMatchObject({ busy: "true", source: null });
  });

  it("shows the error, not a skeleton, when the read failed", () => {
    expect(show({ error: new Error("nope") })).toMatchObject({ busy: null, skeletonRows: 0 });
  });
});
