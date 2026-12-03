import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createTwoFilesPatch } from "diff";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { BridgeMessage } from "../platform/bridge/messages";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { Workspace } from "../platform/git";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { ChangesDiffViewer } from "../shell/workbench/tabs/changes-diff-viewer";
import type { ChangedFile } from "../shell/workbench/tabs/changes-parse";
import type { WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { TooltipProvider } from "../shared/ui/primitives";

const rootPath = "/local/L12-Small-Conflict";
const workspace = {
  id: rootPath,
  path: rootPath,
  repoRoot: rootPath,
  repoSlug: "changes-scroll-fixture",
  baseBranch: "main",
} as Workspace;
const conflictPath = "A-L12-Expanded.md";
const selectedPath = "B-L12-Anchor.txt";
const fixtureCase = new URLSearchParams(window.location.search).get("case") === "marked"
  ? "marked"
  : "markerless";
const isMarked = fixtureCase === "marked";
const prepositionBeforeRead = new URLSearchParams(window.location.search).get("preposition") === "1";
const heldRowText = isMarked
  ? "L12_SHARED_CONTEXT_007"
  : "L12_MARKERLESS_APPEND_005";
const sharedWrappedLine = `L12_SHARED_CONTEXT_005 ${Array.from(
  { length: 22 },
  (_, index) => `wrap005-${String(index + 1).padStart(2, "0")}`,
).join(" ")}`;
const headContents =
  [
    "L12_SHARED_CONTEXT_001",
    "L12_SHARED_CONTEXT_002",
    "L12_SHARED_CONTEXT_003",
    "L12_BASE_BLOCK_001",
    "L12_BASE_BLOCK_002",
    "L12_SHARED_CONTEXT_004",
    sharedWrappedLine,
    "L12_SHARED_CONTEXT_006",
    "L12_SHARED_CONTEXT_007",
  ].join("\n") + "\n";
const anchorContents =
  Array.from(
    { length: 4 },
    (_, index) => `L12_ANCHOR_SMALL_CONFLICT_${String(index + 1).padStart(3, "0")}`,
  ).join("\n") + "\n";
const workingCopy =
  [
    "L12_SHARED_CONTEXT_001",
    "L12_SHARED_CONTEXT_002",
    "L12_SHARED_CONTEXT_003",
    ...(isMarked
      ? [
          "<<<<<<< HEAD",
          "L12_CONFLICT_OURS_001",
          "L12_CONFLICT_OURS_002",
          "=======",
          "L12_CONFLICT_THEIRS_001",
          "L12_CONFLICT_THEIRS_002",
          ">>>>>>> L12-incoming",
        ]
      : ["L12_CONFLICT_OURS_001", "L12_CONFLICT_OURS_002"]),
    "L12_SHARED_CONTEXT_004",
    sharedWrappedLine,
    "L12_SHARED_CONTEXT_006",
    "L12_SHARED_CONTEXT_007",
    ...Array.from(
      { length: 80 },
      (_, index) =>
        `L12_${isMarked ? "MARKED" : "MARKERLESS"}_APPEND_${String(index + 1).padStart(3, "0")}`,
    ),
  ].join("\n") + "\n";
const conflictPatch = [
  `diff --git a/${conflictPath} b/${conflictPath}`,
  createTwoFilesPatch(
    `a/${conflictPath}`,
    `b/${conflictPath}`,
    headContents,
    workingCopy,
    undefined,
    undefined,
    { context: 1000 },
  ).replace(/^=+\n/, ""),
].join("\n");
const anchorPatch = [
  `diff --git a/${selectedPath} b/${selectedPath}`,
  "new file mode 100644",
  createTwoFilesPatch(
    "/dev/null",
    `b/${selectedPath}`,
    "",
    anchorContents,
    undefined,
    undefined,
    { context: 1000 },
  ).replace(/^=+\n/, ""),
].join("\n");
const blankSeedPatch = createTwoFilesPatch(
  "/dev/null",
  `b/${conflictPath}`,
  "",
  "\n".repeat(51),
  undefined,
  undefined,
  { context: 1000 },
);
const blankSeedDiff = [
  `diff --git a/${conflictPath} b/${conflictPath}`,
  "new file mode 100644",
  blankSeedPatch.replace(/^=+\n/, ""),
].join("\n");

let releaseRead: (() => void) | null = null;
let sixWrapObserver: MutationObserver | null = null;
let resolveReadStarted!: () => void;
const readStarted = new Promise<void>((resolve) => {
  resolveReadStarted = resolve;
});
const fixtureEvents: Array<{ sequence: number; event: string; scrollTop: number | null }> = [];

class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() {
    super({
      open: async () => {
        throw new Error("Unexpected fixture bridge wake");
      },
      workspaces: () => [{ ...workspace }],
    });
  }

  override get status() {
    return "connected" as const;
  }

  override statusForWorkspace() {
    return "connected" as const;
  }

  override onWorkspaceStatusChange(_folder: string, callback: () => void) {
    callback();
    return () => {};
  }

  override async request<T extends BridgeMessage = BridgeMessage>(
    message: Partial<BridgeMessage> & { type: string },
  ): Promise<T> {
    const request = message as {
      op?: string;
      params?: Record<string, unknown>;
    };
    let result: unknown = {};
    if (request.op === "file.read" && request.params?.path === conflictPath) {
      recordFixtureEvent("bridge.file.read.start");
      resolveReadStarted();
      return new Promise<T>((resolve) => {
        releaseRead = () => {
          recordFixtureEvent("bridge.file.read.release");
          resolve({
            type: "WORKSPACE_RESPONSE",
            result: {
              kind: "text",
              path: conflictPath,
              content: workingCopy,
              bytes: new TextEncoder().encode(workingCopy).byteLength,
            },
          } as unknown as T);
        };
      });
    }
    if (request.op === "git.diff") {
      if (prepositionBeforeRead && request.params?.filePath === conflictPath)
        recordFixtureEvent("bridge.git.diff.start");
      result = {
        hunks: [],
        patch:
          request.params?.filePath === conflictPath ? conflictPatch : anchorPatch,
      };
    }
    if (request.op === "git.status") {
      result = {
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [{ path: conflictPath, stages: [1, 2, 3] }],
        conflictState: null,
      };
    }
    if (request.op === "codeReview.list")
      result = { workspaceId: rootPath, threads: [], partial: false };
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}

const bridge = new FixtureBridge();
setActiveBridge(bridge);

const filesSource: ChangedFile[] = [
  {
    path: conflictPath,
    status: "conflicted",
    staged: false,
    additions: isMarked ? 87 : 82,
    deletions: 2,
    patch: "",
    binary: false,
  },
  {
    path: selectedPath,
    status: "added",
    staged: false,
    additions: 4,
    deletions: 0,
    patch: anchorPatch,
    binary: false,
  },
];

const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({
  workspaceId: rootPath,
  path: file.path,
  diffScope: "uncommitted",
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");
Object.assign(root.style, {
  height: "972px",
  overflow: "hidden",
  left: "940.5px",
  position: "absolute",
  top: "116px",
  width: "460.66px",
});

function fixtureRoots(): Array<Document | ShadowRoot> {
  const roots: Array<Document | ShadowRoot> = [document];
  for (let index = 0; index < roots.length; index++) {
    for (const element of Array.from(roots[index].querySelectorAll<HTMLElement>("*"))) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  return roots;
}

function findDiffScroller(): HTMLElement {
  const pane = document.querySelector<HTMLElement>('[aria-label^="Changes diff."]');
  if (!pane) throw new Error("Missing Changes diff pane");
  const paneRect = pane.getBoundingClientRect();
  const roots = fixtureRoots();
  const scrollable = roots
    .flatMap((container) => Array.from(container.querySelectorAll<HTMLElement>("*")))
    .filter((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.overflowY === "auto" &&
        element.clientHeight > 0 &&
        Math.abs(rect.height - paneRect.height) < 1 &&
        Math.abs(rect.top - paneRect.top) < 1
      );
    });
  const scroller = scrollable.find((element) => element.scrollHeight > element.clientHeight);
  if (scroller) return scroller;
  const fallback = pane.querySelector<HTMLElement>("div");
  if (!fallback) throw new Error("Missing Changes diff scroller");
  return fallback;
}

function constrainConflictCodeWidthForSixRows() {
  const constrain = () => {
    const row = fixtureRoots()
      .flatMap((root) => Array.from(root.querySelectorAll<HTMLElement>("[data-line]")))
      .find((element) => element.textContent?.includes("L12_SHARED_CONTEXT_005"));
    if (!row) return;
    row.style.setProperty("width", "360px", "important");
    row.style.setProperty("max-width", "360px", "important");
  };
  const observedRoots = new WeakSet<Document | ShadowRoot>();
  const observeRoots = () => {
    for (const root of fixtureRoots()) {
      if (observedRoots.has(root)) continue;
      observedRoots.add(root);
      sixWrapObserver?.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  };
  sixWrapObserver?.disconnect();
  sixWrapObserver = new MutationObserver(() => {
    observeRoots();
    constrain();
  });
  observeRoots();
  constrain();
}

function snapshotGeometry() {
  const scroller = findDiffScroller();
  const roots = fixtureRoots();
  const elements = roots.flatMap((container) =>
    Array.from(container.querySelectorAll<HTMLElement>("*")),
  );
  const rect = (element: HTMLElement | null) => {
    if (!element) return null;
    const { top, bottom, left, width, height } = element.getBoundingClientRect();
    return { top, bottom, left, width, height };
  };
  const headers = elements
    .filter((element) => element.matches('[data-testid="changes-diff-header"]'))
    .sort((first, second) =>
      (first.dataset.filePath ?? "").localeCompare(second.dataset.filePath ?? ""),
    );
  const candidates = elements.filter(
    (element) =>
      element.matches("[data-file], [data-diff]") &&
      !element.parentElement?.closest("[data-file], [data-diff]"),
  );
  const items = candidates.map((element, index) => {
    const header = headers.find((candidate) => element.contains(candidate)) ?? headers[index];
    const conflictPath =
      element.dataset.changesConflictPath ??
      element.querySelector<HTMLElement>("[data-changes-conflict-path]")?.dataset
        .changesConflictPath;
    const path = header?.dataset.filePath ?? conflictPath ?? `item-${index}`;
    return {
      element,
      path,
      representation: element.hasAttribute("data-diff") ? "data-diff" : "data-file",
    };
  });
  const conflictItem = items.find((item) => item.path === conflictPath);
  const anchorItem = conflictItem ?? items[0];
  const lineRows = anchorItem
    ? Array.from(anchorItem.element.querySelectorAll<HTMLElement>("[data-line]"))
    : [];
  const resolvedHeldRow = lineRows.find((row) => row.textContent?.includes(heldRowText));
  const heldRow =
    resolvedHeldRow ??
    lineRows.find((row) => row.getAttribute("data-line") === "14") ??
    lineRows[13] ??
    null;
  const heldRect = rect(heldRow);
  const anchorIndex = heldRow ? lineRows.indexOf(heldRow) : -1;
  const rowsAbove = anchorIndex < 0 ? [] : lineRows.slice(0, anchorIndex);
  const mountedRowsAbove = rowsAbove.length;
  const lineIndex = Number(heldRow?.dataset.lineIndex?.split(",")[0]);
  // Split diffs store the unified row index first; the leading virtual buffer omits mounted DOM rows.
  const rowCountAbove = Number.isInteger(lineIndex)
    ? lineIndex
    : mountedRowsAbove;
  const virtualPrefixRowsAbove = Math.max(0, rowCountAbove - mountedRowsAbove);
  const computed = heldRow ? getComputedStyle(heldRow) : null;
  const contextRow =
    lineRows.find((row) => row.textContent?.includes("L12_SHARED_CONTEXT_005")) ??
    lineRows.find((row) => row.getAttribute("data-line") === "7") ??
    lineRows[6] ??
    null;
  const contextRect = rect(contextRow);
  const contextStyle = contextRow ? getComputedStyle(contextRow) : null;
  const lineHeight = Number.parseFloat(contextStyle?.lineHeight ?? computed?.lineHeight ?? "0");
  const anchorHeader = headers.find(
    (header) => header.dataset.filePath === conflictPath,
  );
  const anchorHeaderRect = rect(anchorHeader ?? null);
  const scrollerRect = rect(scroller);
  return {
    items: items.map(({ path, representation }) => ({ path, representation })),
    anchor: {
      fileKey: anchorItem?.path ?? "",
      side:
        heldRow?.getAttribute("data-line-type") === "change-deletion"
          ? "old"
          : "new",
      line: heldRow?.getAttribute("data-line") ?? (resolvedHeldRow ? null : "14"),
      offset:
        heldRect && scrollerRect ? heldRect.top - scrollerRect.top : null,
      offsetBelowStickyHeader:
        heldRect && scrollerRect && anchorHeaderRect
          ? heldRect.top - scrollerRect.top - anchorHeaderRect.height
          : null,
      visibleBelowStickyHeader:
        !!heldRect &&
        !!scrollerRect &&
        heldRect.top >= scrollerRect.top + (anchorHeaderRect?.height ?? 0) &&
        heldRect.bottom <= scrollerRect.bottom,
      rowCountAbove,
      mountedRowsAbove,
      virtualPrefixRowsAbove,
    },
    wrappedContext: {
      styleWidth: contextRow?.style.width ?? null,
      visualRows:
        contextRect && lineHeight > 0 ? contextRect.height / lineHeight : 0,
    },
  };
}

type ChangesDiffScrollWindow = Window & {
  changesDiffScrollFixture: {
    fixtureCase: "markerless" | "marked";
    heldRowText: string;
    heldLine: string;
    readStarted: Promise<void>;
    releaseRead: () => void;
    constrainConflictCodeWidthForSixRows: () => void;
    selectedPath: string;
    activateRead: () => void;
    recordEvent: (event: string) => void;
    events: () => Array<{ sequence: number; event: string; scrollTop: number | null }>;
    requestSelectedNavigation: () => void;
    snapshotGeometry: () => unknown;
  };
};

(window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture = {
  fixtureCase,
  heldRowText,
  heldLine: "14",
  readStarted,
  constrainConflictCodeWidthForSixRows,
  releaseRead: () => {
    if (!releaseRead) throw new Error("The deferred Local read has not started");
    releaseRead();
  },
  selectedPath,
  activateRead: () => {},
  recordEvent: recordFixtureEvent,
  events: () => [...fixtureEvents],
  requestSelectedNavigation: () => {},
  snapshotGeometry,
};

function recordFixtureEvent(event: string) {
  const scroller = document.querySelector('[aria-label^="Changes diff."]')
    ? findDiffScroller()
    : null;
  fixtureEvents.push({
    sequence: fixtureEvents.length + 1,
    event,
    scrollTop: scroller?.scrollTop ?? null,
  });
}

function ChangesDiffScrollHarness() {
  const [files, setFiles] = useState(() =>
    prepositionBeforeRead
      ? [
          { ...filesSource[0], status: "modified" as const, patch: blankSeedDiff },
          { ...filesSource[1], status: "conflicted" as const },
        ]
      : filesSource,
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [selectionRequest, setSelectionRequest] = useState(0);
  const fixtureWindow = (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture;
  fixtureWindow.activateRead = () => {
    recordFixtureEvent("harness.publish-conflicted-status");
    setFiles((previous) =>
      previous.map((file) =>
        file.path === conflictPath
          ? { ...file, status: "conflicted", patch: "" }
          : file,
      ),
    );
    setRefreshKey((previous) => previous + 1);
  };
  fixtureWindow.requestSelectedNavigation = () => {
    recordFixtureEvent("harness.request-selected-navigation");
    setSelectionRequest((current) => current + 1);
  };
  return (
    <TooltipProvider>
      <DiffWorkerPoolProvider>
        <ChangesDiffViewer
          active
          files={files}
          selected={selectedPath}
          selectionRequest={selectionRequest}
          workspaceId={rootPath}
          cwd={rootPath}
          ownerKey={rootPath}
          refreshKey={refreshKey}
          queryForFile={queryForFile}
          toolbarContainer={null}
        />
      </DiffWorkerPoolProvider>
    </TooltipProvider>
  );
}

createRoot(root).render(<ChangesDiffScrollHarness />);
