// The Changes diff with workspace review threads in two files: comment
// navigation, file comments, editing and @ file mentions in the review box.
// Only engine I/O is synthetic; no request reaches a workspace.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createTwoFilesPatch } from "diff";
import { createRoot } from "react-dom/client";
import type { CodeReviewThread } from "@zeros/protocol/code-review";
import type { BridgeMessage } from "../platform/bridge/messages";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { Workspace } from "../platform/git";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { ChangesDiffViewer } from "../shell/workbench/tabs/changes-diff-viewer";
import type { ChangedFile } from "../shell/workbench/tabs/changes-parse";
import type { WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { TooltipProvider } from "../shared/ui/primitives";
import { setPrefs } from "../shared/theme/store";

const params = new URLSearchParams(location.search);
const rootPath = params.has("cloud")
  ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
  : "/local/review-nav";
if (params.has("theme")) setPrefs({ mode: params.get("theme") === "light" ? "light" : "dark" });
const workspace = { id: rootPath, path: rootPath, repoRoot: rootPath, repoSlug: "review-nav", baseBranch: "main" } as Workspace;
const longPath = "src/review/long-file.ts";
const shortPath = "src/review/short-file.ts";
const lines = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `export const ${prefix}${index + 1} = ${index + 1};`).join("\n") + "\n";
const longContents = lines("value", 160);
const shortContents = lines("short", 12);
const patchFor = (path: string, contents: string) => [
  `diff --git a/${path} b/${path}`,
  "new file mode 100644",
  createTwoFilesPatch("/dev/null", `b/${path}`, "", contents, undefined, undefined, { context: 1000 }).replace(/^=+\n/, ""),
].join("\n");
const VIEWER = "human:viewer";
const now = Date.now();
const lineOf = (contents: string, line: number) => contents.split("\n")[line - 1]!;
let threads: CodeReviewThread[] = [
  thread("t1", longPath, 6, "Rename this constant before it spreads."),
  thread("t2", longPath, 90, "This value is used in three places; consider a shared helper."),
  thread("t3", longPath, 150, "Is this still needed?"),
  thread("t4", shortPath, 4, "Looks good, but add a test."),
];
if (params.has("fileThread"))
  threads.push({
    ...thread("t5", shortPath, 1, "Split this file: it mixes parsing and rendering."),
    anchor: { path: shortPath, side: "new", startLine: 1, endLine: 1, revision: "file", scope: "file" },
  });
if (params.has("edited")) threads[3]!.comments[0]!.editedAt = now - 3_600_000;

function thread(id: string, path: string, line: number, body: string): CodeReviewThread {
  const contents = path === longPath ? longContents : shortContents;
  return {
    id, workspaceId: rootPath, resolved: false, version: 1, createdAt: now - 86_400_000, updatedAt: now - 86_400_000,
    anchor: { path, side: "new", startLine: line, endLine: line, revision: "fixture", context: lineOf(contents, line) },
    comments: [{ id: `${id}-c1`, author: { id: VIEWER, name: "Alex Morgan", kind: "human" }, body, createdAt: now - 86_400_000 }],
  };
}

class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() {
    super({ open: async () => { throw new Error("Unexpected fixture bridge wake"); }, workspaces: () => [{ ...workspace }] });
  }
  override get status() { return "connected" as const; }
  override statusForWorkspace() { return "connected" as const; }
  override onWorkspaceStatusChange(_folder: string, callback: () => void) { callback(); return () => {}; }
  override supportsEngineCapability() { return true; }
  override requestConnected = this.request;
  override async request<T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
    const request = message as { op?: string; params?: Record<string, unknown> };
    let result: unknown = {};
    if (request.op === "git.diff")
      result = { hunks: [], patch: request.params?.filePath === longPath ? patchFor(longPath, longContents) : patchFor(shortPath, shortContents) };
    if (request.op === "git.status") result = { staged: [], unstaged: [], untracked: [], conflicted: [], conflictState: null };
    if (request.op === "codeReview.list")
      result = { workspaceId: rootPath, threads, partial: false, viewerActorId: VIEWER };
    if (request.op === "file.tree")
      result = { files: ["src/review/long-file.ts", "src/review/short-file.ts", "src/app.ts", "src/app.test.ts", "README.md"] };
    if (request.op === "codeReview.create") {
      const input = request.params as { anchor: CodeReviewThread["anchor"]; body: string };
      const created = { ...thread(`t${threads.length + 1}`, input.anchor.path, input.anchor.endLine, input.body), anchor: input.anchor };
      threads = [...threads, created];
      result = created;
    }
    if (request.op === "codeReview.setResolved") {
      const input = request.params as { threadId: string; resolved: boolean };
      threads = threads.map((entry) => entry.id !== input.threadId ? entry : {
        ...entry, version: entry.version + 1, resolved: input.resolved,
      });
      result = threads.find((entry) => entry.id === input.threadId);
    }
    if (request.op === "codeReview.editComment") {
      const input = request.params as { threadId: string; commentId: string; body: string };
      threads = threads.map((entry) => entry.id !== input.threadId ? entry : {
        ...entry, version: entry.version + 1,
        comments: entry.comments.map((comment) => comment.id === input.commentId ? { ...comment, body: input.body, editedAt: Date.now() } : comment),
      });
      result = threads.find((entry) => entry.id === input.threadId);
    }
    (window as unknown as { __requests: unknown[] }).__requests.push(request);
    return { type: "WORKSPACE_RESPONSE", op: request.op, result } as unknown as T;
  }
}
(window as unknown as { __requests: unknown[] }).__requests = [];
setActiveBridge(new FixtureBridge());

const files: ChangedFile[] = [
  { path: longPath, status: "added", staged: false, additions: 160, deletions: 0, patch: patchFor(longPath, longContents), binary: false },
  { path: shortPath, status: "added", staged: false, additions: 12, deletions: 0, patch: patchFor(shortPath, shortContents), binary: false },
];
const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({ workspaceId: rootPath, path: file.path, diffScope: "uncommitted" });

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");
Object.assign(root.style, { position: "absolute", inset: "0", width: "760px", height: "640px", overflow: "hidden" });
root.className = "bg-bg1 flex flex-col";
const toolbar = document.createElement("div");
toolbar.className = "h-9 shrink-0";
const stream = document.createElement("div");
stream.className = "relative min-h-0 flex-1";
root.append(toolbar, stream);
createRoot(stream).render(
  <TooltipProvider>
    <DiffWorkerPoolProvider>
      <ChangesDiffViewer
        active
        files={files}
        selected={longPath}
        selectionRequest={0}
        workspaceId={rootPath}
        cwd={rootPath}
        ownerKey={rootPath}
        refreshKey={0}
        queryForFile={queryForFile}
        toolbarContainer={toolbar}
      />
    </DiffWorkerPoolProvider>
  </TooltipProvider>,
);
