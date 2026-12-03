import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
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
const originalLines = Array.from({ length: 9 }, (_, index) => `accepted line ${index + 1}`);
const addedLines = Array.from(
  { length: 80 },
  (_, index) => `markerless result line ${String(index + 10).padStart(3, "0")}`,
);
const workingCopy = [...originalLines, ...addedLines].join("\n") + "\n";
const conflictPatch = [
  `diff --git a/${conflictPath} b/${conflictPath}`,
  "index 1111111..2222222 100644",
  `--- a/${conflictPath}`,
  `+++ b/${conflictPath}`,
  "@@ -1,9 +1,89 @@",
  ...originalLines.map((line) => ` ${line}`),
  ...addedLines.map((line) => `+${line}`),
  "",
].join("\n");
const anchorPatch = [
  `diff --git a/${selectedPath} b/${selectedPath}`,
  "new file mode 100644",
  "--- /dev/null",
  `+++ b/${selectedPath}`,
  "@@ -0,0 +1,4 @@",
  ...Array.from({ length: 4 }, (_, index) => `+anchor line ${index + 1}`),
  "",
].join("\n");

let releaseRead: (() => void) | null = null;
let resolveReadStarted!: () => void;
const readStarted = new Promise<void>((resolve) => {
  resolveReadStarted = resolve;
});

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
      resolveReadStarted();
      return new Promise<T>((resolve) => {
        releaseRead = () =>
          resolve({
            type: "WORKSPACE_RESPONSE",
            result: {
              kind: "text",
              path: conflictPath,
              content: workingCopy,
              bytes: new TextEncoder().encode(workingCopy).byteLength,
            },
          } as unknown as T);
      });
    }
    if (request.op === "git.diff") {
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

const files: ChangedFile[] = [
  {
    path: conflictPath,
    status: "conflicted",
    staged: false,
    additions: 89,
    deletions: 0,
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
  position: "relative",
  width: "460px",
});

type ChangesDiffScrollWindow = Window & {
  changesDiffScrollFixture: {
    readStarted: Promise<void>;
    releaseRead: () => void;
    selectedPath: string;
    requestSelectedNavigation: () => void;
  };
};

(window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture = {
  readStarted,
  releaseRead: () => {
    if (!releaseRead) throw new Error("The deferred Local read has not started");
    releaseRead();
  },
  selectedPath,
  requestSelectedNavigation: () => {},
};

function ChangesDiffScrollHarness() {
  const [selectionRequest, setSelectionRequest] = useState(0);
  (window as unknown as ChangesDiffScrollWindow).changesDiffScrollFixture.requestSelectedNavigation =
    () => setSelectionRequest((current) => current + 1);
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
          refreshKey={0}
          queryForFile={queryForFile}
          toolbarContainer={null}
        />
      </DiffWorkerPoolProvider>
    </TooltipProvider>
  );
}

createRoot(root).render(<ChangesDiffScrollHarness />);
