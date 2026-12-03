import {
  FileDiff as PierreFileDiff,
  getSharedHighlighter,
} from "@pierre/diffs";
import { createTwoFilesPatch } from "diff";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gitDiff } from "@/renderer/platform/git";
import { readWorkspaceFile } from "@/renderer/platform/files";
import { resetWorkspaceFileDataCacheForTests } from "../../../workspace-file-data-cache";
import {
  beginConflictScrollRangeProtection,
  markConflictScrollRangeMeasured,
  markConflictScrollRangeRendered,
  settleConflictScrollRangeProtection,
} from "../changes-diff-scroll-range";
import {
  changesDiffDataKey,
  initialChangesDiff,
  loadChangesDiffData,
  resetChangesDiffDataForTests,
} from "../changes-diff-data";
import type { ChangedFile } from "../changes-parse";
import { changesDiffPostRenderTarget } from "../changes-diff-post-render";

vi.mock("@/renderer/platform/git", () => ({ gitDiff: vi.fn() }));
vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: vi.fn() }));

const JSDOM = (
  createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (
      html?: string,
      options?: { pretendToBeVisual?: boolean },
    ) => { window: Window & typeof globalThis & { close(): void } };
  }
).JSDOM;

beforeEach(() => {
  resetChangesDiffDataForTests();
  resetWorkspaceFileDataCacheForTests();
  vi.mocked(gitDiff).mockReset();
  vi.mocked(readWorkspaceFile).mockReset();
});

afterEach(() => vi.unstubAllGlobals());

describe("Changes diff viewer post-render lifecycle", () => {
  it("settles a markerless Local unmerged fallback without losing its scroll offset", async () => {
    const path = "src/conflict.ts";
    const indexedContents = Array.from(
      { length: 160 },
      (_, index) => `index line ${index + 1}`,
    );
    const workingContents = [...indexedContents];
    workingContents[80] = "resolved working-copy line";
    const markerlessWorkingCopy = `${workingContents.join("\n")}\n`;
    const indexContents = `${indexedContents.join("\n")}\n`;
    const file: ChangedFile = {
      path,
      status: "conflicted",
      staged: false,
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    expect(initialChangesDiff(file)).toEqual({ loading: true });
    const query = { workspaceId: "/repo", path };
    vi.mocked(readWorkspaceFile).mockResolvedValue({
      kind: "text",
      path,
      content: markerlessWorkingCopy,
      bytes: markerlessWorkingCopy.length,
    });
    vi.mocked(gitDiff).mockResolvedValue({
      hunks: [],
      patch: createTwoFilesPatch(
        path,
        path,
        indexContents,
        markerlessWorkingCopy,
        undefined,
        undefined,
        { context: 1_000 },
      ),
    });

    const data = await loadChangesDiffData(
      changesDiffDataKey(query, file, 0),
      query,
      file,
      "/repo",
    );

    expect(data.conflictFile).toBeUndefined();
    expect(data.fileDiff?.name).toBe(path);
    const fileContents = { name: path, contents: markerlessWorkingCopy };
    expect(
      changesDiffPostRenderTarget({ type: "file", file: fileContents }),
    ).toEqual({ path, file: fileContents });
    expect(
      changesDiffPostRenderTarget({ type: "diff", fileDiff: data.fileDiff }),
    ).toEqual({ path });
    expect(readWorkspaceFile).toHaveBeenCalledOnce();
    expect(gitDiff).toHaveBeenCalledOnce();

    await getSharedHighlighter({ themes: ["github-dark"], langs: ["text"] });
    const dom = new JSDOM(undefined, { pretendToBeVisual: true });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("SVGElement", dom.window.SVGElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("customElements", dom.window.customElements);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const root = dom.window.document.createElement("div");
    const fileContainer = dom.window.document.createElement("div");
    root.appendChild(fileContainer);

    const viewportHeight = 972;
    const scrollTop = 248;
    const placeholderRange = viewportHeight + scrollTop;
    const naturalContentHeight = workingContents.length * 16 + 96;
    let scrollHeight = naturalContentHeight + placeholderRange;
    let actualScrollTop = 0;
    Object.defineProperty(root, "clientHeight", { value: viewportHeight });
    Object.defineProperty(root, "scrollHeight", {
      get: () => scrollHeight,
    });
    Object.defineProperty(root, "scrollTop", {
      get: () => actualScrollTop,
      set: (value: number) => {
        actualScrollTop = Math.min(
          value,
          Math.max(0, scrollHeight - viewportHeight),
        );
      },
    });
    root.scrollTop = scrollTop;
    vi.spyOn(fileContainer, "getBoundingClientRect").mockReturnValue({
      height: naturalContentHeight,
    } as DOMRect);

    const scrollKey = JSON.stringify(["/repo", "all"]);
    let protection = beginConflictScrollRangeProtection(null, {
      key: scrollKey,
      path,
      scrollTop,
      clientHeight: viewportHeight,
    });
    expect(protection?.reservation).toBe(placeholderRange);

    const renderedPaths: string[] = [];
    const renderedTypes: string[] = [];
    const view = new PierreFileDiff({
      theme: "github-dark",
      disableErrorHandling: true,
      onPostRender: (_node, instance, phase) => {
        renderedTypes.push(instance.type);
        if (phase === "unmount") return;
        const target = changesDiffPostRenderTarget(instance);
        const isLoading =
          target?.file?.cacheKey?.startsWith("changes-diff-loading:") === true;
        if (!target || target.path !== path || isLoading) return;
        renderedPaths.push(target.path);
        protection = markConflictScrollRangeRendered(
          protection,
          scrollKey,
          target.path,
        );
      },
    });
    view.render({
      fileDiff: data.fileDiff!,
      fileContainer,
      forceRender: true,
    });
    view.cleanUp();

    expect(renderedTypes).toContain("file-diff");
    expect(renderedPaths).toEqual([path]);
    protection = markConflictScrollRangeMeasured(protection, scrollKey, path);
    const settled = settleConflictScrollRangeProtection(protection, {
      key: scrollKey,
      path,
      scrollHeight: naturalContentHeight + placeholderRange,
      scaffoldHeight: naturalContentHeight,
      clientHeight: viewportHeight,
      paddingTop: 12,
      paddingBottom: 64,
    });

    expect(settled.reservation).toBe(0);
    scrollHeight = naturalContentHeight + settled.reservation;
    root.scrollTop = scrollTop;
    expect(root.scrollTop).toBe(scrollTop);
    dom.window.close();
  });
});
