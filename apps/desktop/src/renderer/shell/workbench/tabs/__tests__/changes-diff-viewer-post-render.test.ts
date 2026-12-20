import {
  FileDiff as PierreFileDiff,
  getSharedHighlighter,
  type FileDiffMetadata,
} from "@pierre/diffs";
import { createTwoFilesPatch } from "diff";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gitDiff } from "@/renderer/platform/git";
import {
  readWorkspaceFile,
  type ReadFileResult,
} from "@/renderer/platform/files";
import { resetWorkspaceFileDataCacheForTests } from "../../../workspace-file-data-cache";
import {
  beginConflictScrollRangeProtection,
  shouldProtectVisibleConflictRead,
} from "../changes-diff-scroll-range";
import {
  changesDiffDataKey,
  initialChangesDiff,
  loadChangesDiffData,
  resetChangesDiffDataForTests,
} from "../changes-diff-data";
import type { ChangedFile } from "../changes-parse";
import {
  changesDiffPostRenderTarget,
  createChangesDiffPostRenderHandler,
  handleChangesDiffConflictItemRendered,
} from "../changes-diff-post-render";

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

let currentWindow: (Window & typeof globalThis & { close(): void }) | undefined;

beforeEach(() => {
  resetChangesDiffDataForTests();
  resetWorkspaceFileDataCacheForTests();
  vi.mocked(gitDiff).mockReset();
  vi.mocked(readWorkspaceFile).mockReset();
});

afterEach(() => {
  currentWindow?.close();
  currentWindow = undefined;
  vi.unstubAllGlobals();
});

describe("Changes diff viewer post-render lifecycle", () => {
  it("settles a Local markerless conflict fallback at the preserved offset (synthetic geometry)", async () => {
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
    expect(file.staged).toBe(false);
    expect(markerlessWorkingCopy).not.toMatch(/<<<<<<<|=======|>>>>>>>/);
    expect(initialChangesDiff(file)).toEqual({ loading: true });

    const query = { workspaceId: "/repo", path };
    const readResult: ReadFileResult = {
      kind: "text",
      path,
      content: markerlessWorkingCopy,
      bytes: markerlessWorkingCopy.length,
    };
    let resolveRead!: (result: ReadFileResult) => void;
    const pendingRead = new Promise<ReadFileResult>((resolve) => {
      resolveRead = resolve;
    });
    vi.mocked(readWorkspaceFile).mockReturnValue(pendingRead);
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

    const load = loadChangesDiffData(
      changesDiffDataKey(query, file, 0, "patch"),
      query,
      file,
      "/repo",
      "patch",
    );
    await vi.waitFor(() => expect(readWorkspaceFile).toHaveBeenCalledOnce());

    await getSharedHighlighter({ themes: ["github-dark"], langs: ["text"] });
    const dom = new JSDOM(undefined, { pretendToBeVisual: true });
    currentWindow = dom.window;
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

    const viewportHeight = 972;
    const scrollOffset = 248;
    const naturalScaffoldHeight = workingContents.length * 16;
    const basePaddingBottom = 64;
    const naturalScrollHeight =
      naturalScaffoldHeight + 12 + basePaddingBottom;
    let trailingReservation = 0;
    let scrollHeight = naturalScrollHeight;
    let actualScrollTop = 0;
    let scrollTopWrites = 0;
    const scroller = dom.window.document.createElement("div");
    const fileContainer = dom.window.document.createElement("div");
    scroller.appendChild(fileContainer);
    Object.defineProperty(scroller, "clientHeight", {
      value: viewportHeight,
    });
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => scrollHeight,
    });
    Object.defineProperty(scroller, "scrollTop", {
      get: () => actualScrollTop,
      set: (value: number) => {
        scrollTopWrites++;
        actualScrollTop = Math.min(
          value,
          Math.max(0, scrollHeight - viewportHeight),
        );
      },
    });
    vi.spyOn(fileContainer, "getBoundingClientRect").mockReturnValue({
      height: naturalScaffoldHeight,
    } as DOMRect);

    scroller.scrollTop = scrollOffset;
    expect(scroller.scrollTop).toBe(scrollOffset);
    resolveRead(readResult);
    const data = await load;

    expect(data.conflictFile).toBeUndefined();
    expect(data.fileDiff?.name).toBe(path);
    expect(readWorkspaceFile).toHaveBeenCalledOnce();
    expect(gitDiff).toHaveBeenCalledOnce();

    const fileContents = { name: path, contents: markerlessWorkingCopy };
    expect(
      changesDiffPostRenderTarget({ type: "file", file: fileContents }),
    ).toEqual({ path, file: fileContents, representation: "file" });
    expect(
      changesDiffPostRenderTarget({ type: "diff", fileDiff: data.fileDiff }),
    ).toEqual({ path, representation: "diff" });
    expect(
      changesDiffPostRenderTarget({ type: "file-diff", fileDiff: data.fileDiff }),
    ).toEqual({ path, representation: "diff" });

    const scrollKey = JSON.stringify(["/repo", "all"]);
    expect(
      shouldProtectVisibleConflictRead({
        isLocal: true,
        active: true,
        visible: true,
        scrollTop: scroller.scrollTop,
        startedIntent: 0,
        currentIntent: 0,
      }),
    ).toBe(true);
    let protection = beginConflictScrollRangeProtection(null, {
      key: scrollKey,
      path,
      scrollTop: scroller.scrollTop,
      clientHeight: viewportHeight,
    });
    expect(protection?.reservation).toBe(viewportHeight + scrollOffset);
    trailingReservation = protection!.reservation;
    scrollHeight = naturalScrollHeight + trailingReservation;

    let measured = false;
    let trailingPadding = basePaddingBottom + trailingReservation;
    const renderedPaths: string[] = [];
    const representations: string[] = [];
    const onPostRender = createChangesDiffPostRenderHandler({
      cwd: "/repo",
      byPath: new Map([[path, file]]),
      measureConflictViewport: vi.fn(),
      onConflictItemRendered: (renderedPath, representation, completed) => {
        renderedPaths.push(renderedPath);
        representations.push(`${representation}:${completed}`);
        if (!completed) return;
        handleChangesDiffConflictItemRendered(renderedPath, {
          active: true,
          isLocal: true,
          scroller,
          isCollapsed: () => false,
          key: scrollKey,
          getProtection: () => protection,
          setProtection: (value) => {
            protection = value;
          },
          isCurrent: () => true,
          paddingTop: 12,
          paddingBottom: basePaddingBottom,
          onRangeSettled: (reservation) => {
            measured = true;
            trailingReservation = reservation;
            trailingPadding = basePaddingBottom + reservation;
            scrollHeight = naturalScrollHeight + reservation;
          },
        });
      },
      getConflictStyle: () => undefined,
      finishRender: vi.fn(),
      labelGutter: vi.fn(),
      setLoadingState: vi.fn(),
      syncRowsStyle: vi.fn(),
    });
    const renderedTypes: string[] = [];
    const view = new PierreFileDiff({
      theme: "github-dark",
      disableErrorHandling: true,
      onPostRender: (node, instance, phase) => {
        renderedTypes.push(instance.type);
        onPostRender(node, instance, phase);
      },
    });
    onPostRender(fileContainer, { type: "file", file: fileContents }, "update");
    expect(trailingReservation).toBe(viewportHeight + scrollOffset);
    expect(measured).toBe(false);
    view.render({
      fileDiff: data.fileDiff!,
      fileContainer,
      forceRender: true,
    });
    view.cleanUp();

    expect(renderedTypes).toContain("file-diff");
    expect(renderedPaths).toEqual([path, path]);
    expect(representations).toEqual(["file:false", "diff:true"]);
    expect(measured).toBe(true);
    expect(trailingReservation).toBe(0);
    expect(trailingPadding).toBe(basePaddingBottom);
    expect(scrollTopWrites).toBe(1);
    expect(scroller.scrollTop).toBe(scrollOffset);
  });

  it("routes confirmed file and diff representations through the production callback", () => {
    const path = "src/conflict.ts";
    const file: ChangedFile = {
      path,
      status: "conflicted",
      staged: false,
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const node = { dataset: {} } as unknown as HTMLElement;
    const renderedPaths: string[] = [];
    const representations: string[] = [];
    const onPostRender = createChangesDiffPostRenderHandler({
      cwd: "/repo",
      byPath: new Map([[path, file]]),
      measureConflictViewport: vi.fn(),
      onConflictItemRendered: (renderedPath, representation, completed) => {
        renderedPaths.push(renderedPath);
        representations.push(`${representation}:${completed}`);
      },
      getConflictStyle: () => undefined,
      finishRender: vi.fn(),
      labelGutter: vi.fn(),
      setLoadingState: vi.fn(),
      syncRowsStyle: vi.fn(),
    });
    const fileContents = { name: path, contents: "resolved" };

    onPostRender(node, { type: "file", file: fileContents }, "mount");
    onPostRender(
      node,
      {
        type: "diff",
        fileDiff: { name: path } as FileDiffMetadata,
      },
      "mount",
    );

    onPostRender(
      node,
      { type: "file", file: { name: path, contents: "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>>", cacheKey: "conflict:resolved" } },
      "update",
    );
    for (const fileContents of [
      { name: path, contents: "", cacheKey: "resolved:empty" },
      { name: path, contents: "Unable to read file", cacheKey: "resolved:error" },
      { name: path, contents: "This file is too large to display.", cacheKey: "resolved:oversized" },
    ])
      onPostRender(node, { type: "file", file: fileContents }, "update");

    expect(renderedPaths).toEqual(Array.from({ length: 6 }, () => path));
    expect(representations).toEqual([
      "file:false",
      "diff:true",
      "file:true",
      "file:true",
      "file:true",
      "file:true",
    ]);
  });
});
