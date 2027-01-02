import {
  DEFAULT_TOKENIZE_MAX_LENGTH,
  getSharedHighlighter,
  hydratePartialDiff,
  renderDiffWithHighlighter,
  renderFileWithHighlighter,
} from "@pierre/diffs";
import { createTwoFilesPatch } from "diff";
import { createRequire } from "node:module";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { parseMergeConflicts } from "@zeros/protocol/merge-conflicts";
import { conflictAnnotations } from "@/renderer/features/code-review/merge-conflict-pierre";
import { gitDiff } from "@/renderer/platform/git";
import { readWorkspaceBlobImage, readWorkspaceFile } from "@/renderer/platform/files";
import { buildUntrackedFiles } from "../changes-untracked-files";
import { loadWorkspaceFileRead, peekWorkspaceFileRead, primeWorkspaceFileDiff, resetWorkspaceFileDataCacheForTests } from "../../../workspace-file-data-cache";

import {
  changesDiffDataWeight,
  changesDiffLoadingState,
  changesLoadingCacheKey,
  changesDiffDataKey,
  completeChangesDiff,
  conflictViewportReservationLines,
  renderedDiffLineHeight,
  initialChangesDiff,
  loadingDiffContents,
  loadChangesDiffData,
  partialChangesDiff,
  peekChangesDiffData,
  placeholderFileContents,
  resetChangesDiffDataForTests,
  withChangesDiffCopyText,
  withoutListPatches,
} from "../changes-diff-data";
import { parseUnifiedDiffFiles, type ChangedFile } from "../changes-parse";
import {
  CHANGES_FILE_CARD_CSS,
  CHANGES_LOADING_BAR_WIDTHS,
  CHANGES_LOADING_LINE_SELECTOR,
  setChangesDiffLoadingState,
} from "../changes-diff-options";

vi.mock("@/renderer/platform/git", () => ({ gitDiff: vi.fn() }));
vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: vi.fn(), readWorkspaceBlobImage: vi.fn() }));

const JSDOM = (
  createRequire(import.meta.url)("jsdom") as {
    JSDOM: new () => { window: { document: Document; close(): void } };
  }
).JSDOM;

beforeEach(() => {
  resetChangesDiffDataForTests();
  resetWorkspaceFileDataCacheForTests();
  vi.mocked(gitDiff).mockReset();
  vi.mocked(readWorkspaceFile).mockReset();
});

function completePatch(before: string, after: string): string {
  return createTwoFilesPatch(
    "long.txt",
    "long.txt",
    before,
    after,
    undefined,
    undefined,
    {
      context: 10_000,
    },
  );
}

describe("untracked SVG in Changes", () => {
  const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

  async function load(cwd: string, content: string, path = "logo.svg") {
    const image = { kind: "image" as const, path, bytes: content.length, dataUrl: `data:image/svg+xml;base64,${btoa(content)}` };
    vi.mocked(readWorkspaceFile).mockResolvedValue(image);
    vi.mocked(gitDiff).mockResolvedValue({ hunks: [], patch: "" });
    const [file] = await buildUntrackedFiles(cwd, [path]);
    const query = { workspaceId: cwd, path };
    const card = await loadChangesDiffData(changesDiffDataKey(query, file!, 0), query, file!, cwd);
    return { file, card, image };
  }

  it.each(["/repo", cloud, `${cloud}/web`, cloud.replace("cloud:", "remote:")])(
    "shares source between counts and the card and keeps Preview separate in %s", async (cwd) => {
      const path = "logo.SVG";
      const content = "<svg>\n<title>Example</title>\n</svg>\n";
      const { file, card, image } = await load(cwd, content, path);
      expect(file).toMatchObject({ additions: 3, lineCountsKnown: true });
      expect(card.fileDiff?.additionLines.join("")).toBe(content);
      expect(card.images).toBeUndefined();
      expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
      expect(await loadWorkspaceFileRead({ cwd, path })).toEqual(image);
      expect(peekWorkspaceFileRead({ cwd, path, source: true })).toMatchObject({ kind: "text", content });
    },
  );

  it("uses the Git patch once the open SVG is staged", async () => {
    const cwd = "/repo", path = "logo.svg";
    const { card } = await load(cwd, "<svg/>\n");
    expect(card.fileDiff?.additionLines).toEqual(["<svg/>\n"]);
    const patch = "diff --git a/logo.svg b/logo.svg\nnew file mode 100644\n--- /dev/null\n+++ b/logo.svg\n@@ -0,0 +1 @@\n+<svg width='10'/>\n";
    const [file] = parseUnifiedDiffFiles(patch);
    const query = { workspaceId: cwd, path };
    primeWorkspaceFileDiff(query, patch);
    const staged = await loadChangesDiffData(changesDiffDataKey(query, file!, 1, "patch"), query, file!, cwd, "patch");
    expect(staged.fileDiff?.additionLines).toEqual(["<svg width='10'/>\n"]);
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["empty", "", "Empty file", true],
    ["UTF-16", "<\0s\0v\0g\0", "Binary file changed", false],
    ["oversized", "x".repeat(2_000_001), "This file is too big to show here.", false],
  ] as const)("handles %s SVG input", async (_kind, content, message, counted) => {
    const { file, card } = await load("/repo", content);
    expect(file?.lineCountsKnown).toBe(counted);
    expect(card.message).toBe(message);
    expect(card.fileDiff).toBeUndefined();
  });
});

describe("Changes complete diff data", () => {
  it("reserves the known +/- geometry without a loading sentence", () => {
    const file: ChangedFile = {
      path: "new.txt",
      status: "untracked",
      additions: 4,
      deletions: 1,
      patch: "",
      binary: false,
    };

    expect(initialChangesDiff(file)).toEqual({ loading: true });
    expect(loadingDiffContents(file).split("\n")).toHaveLength(4);
    expect(
      loadingDiffContents({ ...file, additions: Number.MAX_SAFE_INTEGER }).split("\n"),
    ).toHaveLength(1024);
    const loadingContents = loadingDiffContents(file);
    const firstKey = changesLoadingCacheKey(file.path, loadingContents);
    const secondKey = changesLoadingCacheKey("other.txt", loadingContents);
    expect(firstKey).toMatch(/^changes-diff-loading:/);
    expect(firstKey).not.toBe(secondKey);
    expect(placeholderFileContents("new.txt", loadingContents, firstKey).cacheKey)
      .toBe(firstKey);
    expect(placeholderFileContents("new.txt", "").cacheKey).toBeUndefined();
  });

  it("reserves the exact row count Pierre renders for untracked files", async () => {
    const highlighter = await getSharedHighlighter({
      themes: ["github-dark"],
      langs: ["text"],
    });
    const options = {
      theme: "github-dark",
      tokenizeMaxLineLength: DEFAULT_TOKENIZE_MAX_LENGTH,
      useTokenTransformer: false,
    };
    const diffOptions = {
      ...options,
      lineDiffType: "none" as const,
      maxLineDiffLength: DEFAULT_TOKENIZE_MAX_LENGTH,
    };
    const cases = [
      { lineCount: 1, terminalNewline: false },
      { lineCount: 1, terminalNewline: true },
      { lineCount: 12, terminalNewline: false },
      { lineCount: 12, terminalNewline: true },
      { lineCount: 400, terminalNewline: false },
      { lineCount: 400, terminalNewline: true },
    ];
    const mismatches: string[] = [];
    for (const { lineCount, terminalNewline } of cases) {
      const lines = Array.from({ length: lineCount }, (_, index) => `line ${index + 1}`);
      const contents = `${lines.join("\n")}${terminalNewline ? "\n" : ""}`;
      const file: ChangedFile = {
        path: "long.txt",
        status: "untracked",
        additions: lineCount,
        deletions: 0,
        patch: "",
        binary: false,
      };
      const final = partialChangesDiff(completePatch("", contents), file);
      expect(final.fileDiff?.additionLines).toHaveLength(lineCount);
      if (!final.fileDiff) throw new Error("Missing final untracked diff");
      const renderRows = (fileContents: string) =>
        renderFileWithHighlighter(
          { name: file.path, contents: fileContents, lang: "text" },
          highlighter,
          options,
          { forcePlainText: true },
        ).code.length;
      const placeholderRows = renderRows(loadingDiffContents(file));
      const finalRows = renderDiffWithHighlighter(
        final.fileDiff,
        highlighter,
        diffOptions,
        { forcePlainText: true },
      ).code.additionLines.length;
      if (placeholderRows !== finalRows) {
        mismatches.push(
          `${lineCount} lines, terminal newline ${terminalNewline}: placeholder ${placeholderRows}, final ${finalRows}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("reserves the Local conflict loading viewport without padding confirmed contents", async () => {
    const conflict: ChangedFile = {
      path: "conflict.txt",
      status: "conflicted",
      additions: 0,
      deletions: 0,
      patch: "",
      binary: false,
    };
    const dom = new JSDOM();
    const host = dom.window.document.createElement("diffs-container");
    const shadowRoot = host.attachShadow({ mode: "open" });
    const line = dom.window.document.createElement("span");
    line.setAttribute("data-line", "1");
    line.style.lineHeight = "16px";
    vi.spyOn(line, "getBoundingClientRect").mockReturnValue({
      height: 48,
    } as DOMRect);
    shadowRoot.appendChild(line);
    const scroller = dom.window.document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { value: 640 });
    scroller.appendChild(host);
    const smallContent = [
      "before",
      "<<<<<<< ours",
      "ours long line that wraps at the measured Changes viewport width",
      "ours second line",
      "=======",
      "theirs long line that wraps at the measured Changes viewport width",
      "theirs second line",
      "theirs third line",
      ">>>>>>> theirs",
      "after one",
      "after two",
      "after three",
      "after four",
      "after five",
    ].join("\n");
    const highlighter = await getSharedHighlighter({
      themes: ["github-dark"],
      langs: ["text"],
    });
    const options = {
      theme: "github-dark",
      tokenizeMaxLineLength: DEFAULT_TOKENIZE_MAX_LENGTH,
      useTokenTransformer: false,
    };
    const renderRows = (contents: string) =>
      renderFileWithHighlighter(
        { name: conflict.path, contents, lang: "text" },
        highlighter,
        options,
        { forcePlainText: true },
      ).code.length;
    const viewportHeight = scroller.clientHeight;
    const lineHeight = renderedDiffLineHeight(scroller);
    expect(lineHeight).toBe(16);
    const viewportLines = conflictViewportReservationLines(
      viewportHeight,
      lineHeight,
    );
    const reservedRows = renderRows(loadingDiffContents(conflict, viewportLines));
    const smallRows = renderRows(smallContent);
    expect(renderRows(smallContent)).toBe(smallRows);
    const largeContent = [
      "<<<<<<< ours",
      ...Array.from({ length: 40 }, (_, index) => `ours ${index}`),
      "=======",
      ...Array.from({ length: 40 }, (_, index) => `theirs ${index}`),
      ">>>>>>> theirs",
    ].join("\n");
    const largeRows = renderRows(largeContent);
    const parsed = parseMergeConflicts(smallContent);
    const annotations = conflictAnnotations(parsed, {
      canAccept: true,
      payload: (annotation, key) => ({ annotation, key }),
    });

    expect(viewportLines * lineHeight).toBe(viewportHeight);
    expect(reservedRows).toBe(viewportLines);
    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.metadata.annotation.kind).toBe("actions");
    expect(reservedRows - smallRows).toBeGreaterThan(0);
    expect(largeRows).toBeGreaterThan(reservedRows);
    expect(loadingDiffContents(conflict, 1).split("\n")).toHaveLength(1);
    expect(conflictViewportReservationLines(50_000, 1)).toBe(1024);
    expect(conflictViewportReservationLines(0, 16)).toBe(1);
    dom.window.close();
  });

  it("paints only six varied bars on Pierre's empty rendered line", async () => {
    const highlighter = await getSharedHighlighter({
      themes: ["github-dark"],
      langs: ["text"],
    });
    const hast = highlighter.codeToHast("", { lang: "text", theme: "github-dark" });
    const pre = hast.children[0];
    if (!pre || pre.type !== "element" || pre.tagName !== "pre")
      throw new Error("Missing rendered pre element");
    const code = pre.children[0];
    if (!code || code.type !== "element" || code.tagName !== "code")
      throw new Error("Missing rendered code element");
    const line = code.children[0];
    if (!line || line.type !== "element")
      throw new Error("Missing rendered empty line");
    line.properties["data-line"] = "1";
    const dom = new JSDOM();
    const host = dom.window.document.createElement("diffs-container");
    const shadowRoot = host.attachShadow({ mode: "open" });
    const fileNode = dom.window.document.createElement("div");
    fileNode.setAttribute("data-file", "");
    const appendHast = (parent: Element, node: (typeof hast.children)[number] | (typeof line.children)[number]) => {
      if (node.type === "text") {
        if (node.value) parent.appendChild(dom.window.document.createTextNode(node.value));
        return;
      }
      if (node.type !== "element") return;
      const element = dom.window.document.createElement(node.tagName);
      for (const [key, value] of Object.entries(node.properties)) {
        if (typeof value === "string") element.setAttribute(key, value);
      }
      for (const child of node.children) appendHast(element, child as typeof line.children[number]);
      parent.appendChild(element);
    };
    appendHast(fileNode, line as typeof line);
    shadowRoot.appendChild(fileNode);

    expect(shadowRoot.querySelector(CHANGES_LOADING_LINE_SELECTOR)).not.toBeNull();
    expect(shadowRoot.querySelector("[data-file] [data-line]:has(> br:only-child)")).toBeNull();
    expect(CHANGES_LOADING_BAR_WIDTHS).toEqual([72, 54, 88, 40, 66, 30]);
    for (const width of CHANGES_LOADING_BAR_WIDTHS)
      expect(CHANGES_FILE_CARD_CSS).toContain(`width: ${width}%;`);
    expect(CHANGES_FILE_CARD_CSS).toContain(":nth-child(-n+6)::before");
    expect(shadowRoot.querySelectorAll(CHANGES_LOADING_LINE_SELECTOR)).toHaveLength(1);
    dom.window.close();
  });

  it("keeps completed empty and explanatory results out of loading state", () => {
    expect(completeChangesDiff("", "empty.txt")).toEqual({
      message: "No textual changes",
    });
    expect(completeChangesDiff("not a patch", "empty.txt")).toEqual({
      message: "No textual diff available for this file",
    });
  });

  it("resolves retained loading state only when no confirmed value exists", () => {
    const seed = { loading: true };
    expect(changesDiffLoadingState(undefined, seed)).toBe(true);
    expect(changesDiffLoadingState({ message: "No textual changes" }, seed)).toBe(false);
    expect(changesDiffLoadingState({ loading: true }, seed)).toBe(true);
  });

  it("gates skeleton painting to the loading card marker", () => {
    expect(CHANGES_FILE_CARD_CSS).toContain(
      ":host([data-changes-loading]) [data-file]",
    );
  });

  it("marks only mounted cold file cards busy, not the whole virtualized pane", () => {
    const dom = new JSDOM();
    const document = dom.window.document;
    const pane = document.createElement("div");
    const mountedColdCard = document.createElement("diffs-container");
    const offscreenCard = document.createElement("diffs-container");
    pane.append(mountedColdCard, offscreenCard);

    setChangesDiffLoadingState(mountedColdCard, true);

    expect(mountedColdCard.getAttribute("aria-busy")).toBe("true");
    expect(mountedColdCard.hasAttribute("data-changes-loading")).toBe(true);
    expect(pane.hasAttribute("aria-busy")).toBe(false);
    expect(offscreenCard.hasAttribute("aria-busy")).toBe(false);

    setChangesDiffLoadingState(mountedColdCard, false);
    expect(mountedColdCard.hasAttribute("aria-busy")).toBe(false);
    expect(mountedColdCard.hasAttribute("data-changes-loading")).toBe(false);
    dom.window.close();
  });

  it("keeps a warm lazy diff when rendering other uncached summary rows", async () => {
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const query = { workspaceId: "workspace", path: file.path };
    vi.mocked(gitDiff).mockResolvedValue({
      hunks: [],
      patch: completePatch("before\n", "after\n"),
    });
    const key = changesDiffDataKey(query, file, 0);
    const value = await loadChangesDiffData(key, query, file, "/repo");
    for (let i = 0; i < 1_001; i++) peekChangesDiffData(`uncached-${i}`);
    expect(peekChangesDiffData(key)).toBe(value);
  });

  it.each([
    ["Local", "/repo"],
    ["cloud", "cloud://org/workspace"],
  ])(
    "draws a one-line edit in a 10 MB %s file without a list patch from its three-line patch",
    async (_, workspaceId) => {
      const line = `${"x".repeat(99)}\n`;
      const before = line.repeat(100_000);
      const after = `${line.repeat(50_000)}changed\n${line.repeat(49_999)}`;
      const threeLine = createTwoFilesPatch("big.txt", "big.txt", before, after);
      const full = createTwoFilesPatch("big.txt", "big.txt", before, after, undefined, undefined, {
        context: 1_000_000,
      });
      expect(full.length).toBeGreaterThan(8 * 1024 * 1024);
      vi.mocked(gitDiff).mockImplementation(async (opts) => ({
        hunks: [],
        patch: opts.fullContext ? full : threeLine,
      }));
      const file: ChangedFile = {
        path: "big.txt",
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "",
        binary: false,
      };
      const query = { workspaceId, path: file.path, diffScope: "all" as const };

      const value = await loadChangesDiffData(
        changesDiffDataKey(query, file, 0, "patch"),
        query,
        file,
        "/repo",
        "patch",
      );

      expect(gitDiff).toHaveBeenCalledTimes(1);
      expect(vi.mocked(gitDiff).mock.calls[0]?.[0].fullContext).toBeUndefined();
      expect(value.message).toBeUndefined();
      expect(value.fileDiff?.isPartial).toBe(true);
      expect(value.fileDiff?.additionLines.join("")).toContain("changed\n");
      expect(value.loadedFiles).toBeUndefined();

      // Full context is a separate read, made only when hidden lines expand.
      const expanded = await loadChangesDiffData(
        changesDiffDataKey(query, file, 0),
        query,
        file,
        "/repo",
      );
      expect(vi.mocked(gitDiff).mock.calls[1]?.[0].fullContext).toBe(true);
      expect(expanded.notice).toBe("Unchanged lines are unavailable for this large file.");
      expect(expanded.message).toBeUndefined();
      expect(changesDiffDataKey(query, file, 0, "patch")).not.toBe(
        changesDiffDataKey(query, file, 0),
      );
    },
  );

  it("loads a restored turn without an inline patch through its exact snapshot range", async () => {
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const query = {
      workspaceId: "workspace",
      path: file.path,
      diffScope: "turn" as const,
      turnChatId: "chat",
      turnId: "turn",
    };
    vi.mocked(gitDiff).mockResolvedValue({
      hunks: [],
      patch: completePatch("before\n", "after\n"),
    });
    const value = await loadChangesDiffData(
      changesDiffDataKey(query, file, 0),
      query,
      file,
      "/repo",
    );
    expect(value.loadedFiles?.newFile.contents).toBe("after\n");
    expect(gitDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        fullContext: true,
        history: {
          kind: "turn-range",
          from: { chatId: "chat", turnId: "turn" },
          to: { chatId: "chat", turnId: "turn" },
        },
      }),
    );
  });

  it("reads a whitespace-blind patch with Hide whitespace and names a whitespace-only file", async () => {
    const file: ChangedFile = { path: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "", binary: false };
    const query = { workspaceId: "workspace", path: file.path, diffScope: "uncommitted" as const, ignoreWhitespace: true };
    vi.mocked(gitDiff).mockResolvedValue({ hunks: [], patch: "" });
    const value = await loadChangesDiffData(changesDiffDataKey(query, file, 0), query, file, "/repo");
    expect(value).toEqual({ message: "Only whitespace changed" });
    expect(gitDiff).toHaveBeenCalledWith(expect.objectContaining({ ignoreWhitespace: true, mode: "worktree-vs-head" }));
    expect(changesDiffDataKey(query, file, 0)).not.toBe(changesDiffDataKey({ ...query, ignoreWhitespace: undefined }, file, 0));
  });

  it("reads a turn through its snapshot range when hiding whitespace, at the first-draw depth", async () => {
    const file: ChangedFile = { path: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "", binary: false };
    const query = { workspaceId: "workspace", path: file.path, diffScope: "turn" as const, turnChatId: "chat", turnId: "turn", ignoreWhitespace: true };
    vi.mocked(gitDiff).mockResolvedValue({ hunks: [], patch: completePatch("a\n", "b\n") });
    await loadChangesDiffData(changesDiffDataKey(query, file, 0, "patch"), query, file, "/repo", "patch");
    const args = vi.mocked(gitDiff).mock.calls[0][0];
    expect(args).toMatchObject({ ignoreWhitespace: true, history: { kind: "turn-range" } });
    expect(args.fullContext).toBeUndefined();
  });

  it("drops list patches for Hide whitespace but keeps each file's content hash", () => {
    const text: ChangedFile = { path: "a.ts", status: "modified", additions: 1, deletions: 1, patch: "diff --git a/a.ts b/a.ts\n", binary: false };
    const hashed: ChangedFile = { ...text, path: "b.ts", hash: "h" };
    const binary: ChangedFile = { ...text, path: "c.png", binary: true };
    const conflict: ChangedFile = { ...text, path: "d.ts", status: "conflicted" };
    const [a, b, c, d] = withoutListPatches([text, hashed, binary, conflict]);
    expect(a).toMatchObject({ patch: "", hash: expect.any(String) });
    expect(a.hash).not.toBe("");
    expect(b).toMatchObject({ patch: "", hash: "h" });
    expect(c).toBe(binary);
    expect(d).toBe(conflict);
  });

  it("loads a changed image's pictures instead of saying a binary file changed", async () => {
    const patch = "diff --git a/logo.png b/logo.png\nindex 1a2b3c4..5d6e7f8 100644\nBinary files a/logo.png and b/logo.png differ\n";
    const file: ChangedFile = { path: "logo.png", status: "modified", additions: 0, deletions: 0, patch, binary: true };
    const other: ChangedFile = { ...file, path: "font.woff2" };
    expect(initialChangesDiff(file)).toEqual({ loading: true });
    expect(initialChangesDiff(other)).toEqual({ message: "Binary file changed" });
    vi.mocked(readWorkspaceBlobImage).mockImplementation(async (_cwd, path, blob) => ({ kind: "image", path, bytes: 3, dataUrl: `data:image/png;base64,${blob}`, blobId: blob }));
    const query = { workspaceId: "workspace", path: file.path, diffScope: "commit" as const, diffSha: "abc" };
    expect(await loadChangesDiffData(changesDiffDataKey(query, file, 0), query, file, "/repo")).toEqual({
      images: {
        before: { src: "data:image/png;base64,1a2b3c4", bytes: 3 },
        after: { src: "data:image/png;base64,5d6e7f8", bytes: 3 },
      },
    });
    expect(gitDiff).not.toHaveBeenCalled();
  });

  it("keeps the size cap as a last resort when a first-draw patch exceeds the display limit", async () => {
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const query = { workspaceId: "workspace", path: file.path };
    vi.mocked(gitDiff).mockResolvedValue({
      hunks: [],
      patch: "x".repeat(8 * 1024 * 1024 + 1),
    });
    const value = await loadChangesDiffData(
      changesDiffDataKey(query, file, 0, "patch"),
      query,
      file,
      "/repo",
      "patch",
    );
    expect(value.message).toBe("This file is too big to show here.");
    expect(value.fileDiff).toBeUndefined();
  });

  it.each([
    [
      "Local",
      "GIT_COMMAND_FAILED",
      "diff is larger than 64 MB — too big to display; view individual files or commits instead",
    ],
    [
      "Cloud",
      "GIT_OUTPUT_TOO_LARGE",
      "This result is too large. Select a file to view its changes.",
    ],
    [
      "Local transport",
      "GIT_OUTPUT_TOO_LARGE",
      "This result is too large. Select a file to view its changes.",
    ],
    [
      "Local history",
      "GIT_COMMAND_FAILED",
      "Selected history is too large to display. Select a smaller range or an individual file.",
    ],
    [
      "Another computer",
      "REMOTE_TOO_LARGE",
      "This change is too large to show from another computer.",
    ],
  ])("says that the selected file is too big, without asking to select one (%s)", async (placement, code, message) => {
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const query = {
      workspaceId: placement === "Cloud" ? "cloud://org/workspace"
        : placement === "Another computer" ? "remote://33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444" : "workspace",
      path: file.path,
    };
    const error = Object.assign(new Error(message), { code });
    vi.mocked(gitDiff).mockRejectedValue(error);

    const value = await loadChangesDiffData(
      changesDiffDataKey(query, file, 0),
      query,
      file,
      "/repo",
    );

    expect(value).toEqual({ message: "This file is too big to show here." });
  });

  it("keeps unrelated lazy diff failures rejectable for retry", async () => {
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "",
      binary: false,
    };
    const query = { workspaceId: "workspace", path: file.path };
    const failure = new Error("Git is temporarily unavailable.");
    vi.mocked(gitDiff).mockRejectedValue(failure);

    await expect(
      loadChangesDiffData(changesDiffDataKey(query, file, 0), query, file, "/repo"),
    ).rejects.toBe(failure);
  });

  it.each([
    ["Local", "/repo"],
    ["cloud", "cloud://org/workspace"],
  ])(
    "shows the size explanation for an oversized untracked text file in %s",
    async (_, workspaceId) => {
      const file: ChangedFile = {
        path: "large.txt",
        status: "untracked",
        additions: 0,
        deletions: 0,
        patch: "",
        binary: false,
        isNewFile: true,
      };
      const query = { workspaceId, path: file.path };
      vi.mocked(gitDiff).mockResolvedValue({ hunks: [], patch: "" });
      vi.mocked(readWorkspaceFile).mockResolvedValue({
        kind: "too-large",
        path: file.path,
        bytes: 52_900_000,
      });

      const value = await loadChangesDiffData(
        changesDiffDataKey(query, file, 0),
        query,
        file,
        "/repo",
      );

      expect(value.message).toBe("This file is too big to show here.");
      expect(value.fileDiff).toBeUndefined();
    },
  );

  it.each(["modified", "added", "deleted"] as const)(
    "draws a lazily loaded %s row without an inline patch from its three-line patch",
    async (status) => {
      const contents = `${Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
      const before = status === "added" ? "" : contents;
      const after =
        status === "deleted" ? "" : contents.replace("line 40\n", "changed\n");
      const file: ChangedFile = {
        path: "long.txt",
        status,
        additions: 1,
        deletions: 1,
        patch: "",
        binary: false,
      };
      const query = {
        workspaceId: "workspace",
        path: file.path,
        diffScope: "all" as const,
      };
      vi.mocked(gitDiff).mockResolvedValue({
        hunks: [],
        patch: createTwoFilesPatch(
          status === "added" ? "/dev/null" : "long.txt",
          status === "deleted" ? "/dev/null" : "long.txt",
          before,
          after,
          undefined,
          undefined,
          { context: 3 },
        ),
      });

      expect(initialChangesDiff(file).fileDiff).toBeUndefined();
      const value = await loadChangesDiffData(
        changesDiffDataKey(query, file, 0, "patch"),
        query,
        file,
        "/repo",
        "patch",
      );

      expect(vi.mocked(gitDiff).mock.calls[0]?.[0].fullContext).toBeUndefined();
      expect(value.loadedFiles).toBeUndefined();
      if (status === "modified") {
        expect(value.fileDiff?.isPartial).toBe(true);
        expect(value.fileDiff?.hunks[0]?.collapsedBefore).toBeGreaterThan(0);
        expect(value.fileDiff?.additionLines.join("")).toBe(
          "line 37\nline 38\nline 39\nchanged\nline 41\nline 42\nline 43\n",
        );
      } else {
        expect(value.fileDiff?.deletionLines.join("")).toBe(before);
        expect(value.fileDiff?.additionLines.join("")).toBe(after);
      }
      expect(value.message).toBeUndefined();
    },
  );

  it("reconstructs both complete snapshots so Pierre can expand unchanged lines", async () => {
    const before = `${Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    const after = before.replace("line 40\n", "changed line\n");
    const partial = initialChangesDiff({
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: createTwoFilesPatch("long.txt", "long.txt", before, after),
      binary: false,
    }).fileDiff;

    const result = await completeChangesDiff(
      completePatch(before, after),
      "long.txt",
    );
    const hydrated = hydratePartialDiff("clone", partial!, result.loadedFiles!);

    expect(result.copyText).toBe(after);
    expect(result.loadedFiles).toMatchObject({
      oldFile: { name: "long.txt", contents: before },
      newFile: { name: "long.txt", contents: after },
    });
    expect(hydrated).toMatchObject({
      name: "long.txt",
      isPartial: false,
      type: "change",
    });
    expect(hydrated.deletionLines.join("")).toBe(before);
    expect(hydrated.additionLines.join("")).toBe(after);
    expect(hydrated.hunks[0]?.collapsedBefore).toBeGreaterThan(0);
    expect(partial?.isPartial).toBe(true);
    expect(result.notice).toBeUndefined();
  });

  it("keeps the ordinary short patch as an immediate partial first paint", () => {
    const before = `${Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    const after = before.replace("line 10\n", "changed\n");
    const file: ChangedFile = {
      path: "long.txt",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: createTwoFilesPatch("long.txt", "long.txt", before, after),
      binary: false,
    };

    const result = initialChangesDiff(file);
    expect(result.fileDiff?.isPartial).toBe(true);
    expect(result.fileDiff?.deletionLines.join("")).not.toBe(before);
  });

  it("preserves missing final newlines in native hydration contents", () => {
    const result = completeChangesDiff(
      completePatch("before", "after"),
      "long.txt",
    );

    expect(result.loadedFiles?.oldFile?.contents).toBe("before");
    expect(result.loadedFiles?.newFile.contents).toBe("after");
    expect(result.copyText).toBe("after");
  });

  it("uses the old and new names when hydrating a changed rename", () => {
    const patch = [
      "diff --git a/old.txt b/new.txt",
      "similarity index 50%",
      "rename from old.txt",
      "rename to new.txt",
      "--- a/old.txt",
      "+++ b/new.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "",
    ].join("\n");
    const result = completeChangesDiff(patch, "new.txt");

    expect(result.loadedFiles).toMatchObject({
      oldFile: { name: "old.txt", contents: "before\n" },
      newFile: { name: "new.txt", contents: "after\n" },
    });
  });

  it("recognizes binary and metadata-only cards without inventing text", async () => {
    const binary = await completeChangesDiff(
      "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
      "logo.png",
    );
    expect(binary).toEqual({ message: "Binary file changed" });

    const rename = await completeChangesDiff(
      "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n",
      "new.txt",
    );
    expect(rename).toEqual({ message: "File metadata changed" });
  });

  it("supplies current contents to metadata-only file-card copy actions", () => {
    const metadata = { message: "File metadata changed" };
    expect(withChangesDiffCopyText(metadata, "unchanged contents\n")).toEqual({
      message: "File metadata changed",
      copyText: "unchanged contents\n",
    });
    const deleted = { ...metadata, copyText: "deleted contents\n" };
    expect(withChangesDiffCopyText(deleted, "current contents\n")).toBe(
      deleted,
    );
  });

  it("accounts for retained full snapshots in the cache budget", async () => {
    const result = await completeChangesDiff(
      completePatch("before\n", "after\n"),
      "long.txt",
    );
    expect(changesDiffDataWeight(result)).toBeGreaterThan(
      (result.copyText?.length ?? 0) * 2,
    );
  });
});

describe("placeholderFileContents", () => {
  // @pierre/diffs asserts by object identity that a collapsed re-render of a
  // file item commits the object it prepared layout for. A fresh but equal
  // object for the same card threw and unmounted the whole Changes surface.
  it("returns one shared object per path and message", () => {
    const first = placeholderFileContents("a.txt", "No textual changes");
    expect(placeholderFileContents("a.txt", "No textual changes")).toBe(first);
    expect(first).toEqual({
      name: "a.txt",
      contents: "No textual changes",
      lang: "text",
    });
    expect(placeholderFileContents("a.txt", "Binary file changed")).not.toBe(
      first,
    );
    expect(placeholderFileContents("b.txt", "No textual changes")).not.toBe(
      first,
    );
  });

  it("keeps recently rendered placeholders when older ones are evicted", () => {
    const live = placeholderFileContents("live.txt", "Loading diff…");
    const stale = placeholderFileContents("stale.txt", "No textual changes");
    for (let index = 0; index < 4100; index += 1) {
      placeholderFileContents(`other-${index}.txt`, "No textual changes");
      // A mounted card touches its placeholder on every items pass.
      if (index % 1000 === 0)
        placeholderFileContents("live.txt", "Loading diff…");
    }
    expect(placeholderFileContents("live.txt", "Loading diff…")).toBe(live);
    expect(placeholderFileContents("stale.txt", "No textual changes")).not.toBe(
      stale,
    );
  });
});
