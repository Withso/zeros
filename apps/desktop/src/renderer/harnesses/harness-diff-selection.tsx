// Browser fixture: every view that draws a diff, with files longer than the
// screen. `?view=changes|file|source|editable`, `?layout=split`,
// `?cloud`, `?theme=light` and `?lines=20000` pick what is shown;
// `diffSelection` changes the files the way an agent's edit does.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createTwoFilesPatch } from "diff";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ReviewDiffView, ReviewSourceView } from "../features/code-review/review-code-view";
import { ReviewDraftStore } from "../features/code-review/review-draft-store";
import type { CodeReviewController } from "../features/code-review/use-code-review";
import type { BridgeMessage } from "../platform/bridge/messages";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { Workspace } from "../platform/git";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { AddToChatPopup } from "../shell/workbench/tabs/add-to-chat-popup";
import { ChangesDiffViewer } from "../shell/workbench/tabs/changes-diff-viewer";
import type { ChangedFile } from "../shell/workbench/tabs/changes-parse";
import { EditableDiffEditor } from "../shell/workbench/tabs/code-editor/editable-diff-editor";
import { readCodeSelection } from "../shell/workbench/tabs/code-selection";
import { setDiffStyle, useDiffStyle } from "../shell/workbench/tabs/diff-style-store";
import { invalidateWorkspaceFileData, primeWorkspaceFileDiff, type WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { setPrefs } from "../shared/theme/store";
import { TooltipProvider } from "../shared/ui/primitives";
import { Toaster } from "../shared/ui/primitives/elements";

const params = new URLSearchParams(location.search);
const view = params.get("view") ?? "changes";
setPrefs({ mode: params.get("theme") === "light" ? "light" : "dark" });
setDiffStyle(params.get("layout") === "split" ? "split" : "unified");
const rootPath = params.has("cloud")
  ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
  : "/local/diff-selection";
const workspace = { id: rootPath, path: rootPath, repoRoot: rootPath, repoSlug: "shop", baseBranch: "main" } as Workspace;

const source = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `export const ${name}${index + 1} = (cents: number) => cents * ${index + 1};\n`).join("");
/** Every third line is new, so removed and added lines alternate. */
const edited = (text: string) =>
  text.split("\n").map((line, index) => (line && index % 3 === 1 ? line.replace("cents *", "Math.round(cents) *") : line)).join("\n");
const git = (path: string, before: string, after: string, context = 3) => {
  const body = createTwoFilesPatch(before ? `a/${path}` : "/dev/null", `b/${path}`, before, after, undefined, undefined, { context }).split("\n").slice(2).join("\n");
  return `diff --git a/${path} b/${path}\n${before ? "" : "new file mode 100644\n"}${body}`;
};
const long = Number(params.get("lines") ?? 300);
/** What each path had, and has now. */
const texts = new Map<string, [before: string, after: string]>([
  ["src/orders.ts", [source("order", 300), edited(source("order", 300))]],
  ["src/prices.ts", ["", source("price", long)]],
  ["src/refunds.ts", ["", source("refund", 200)]],
  ["src/taxes.ts", [source("tax", 120), source("tax", 120).replace("* 20;", "* 21;").replace("* 90;", "* 91;")]],
  ["src/wrapped.txt", ["", "needle\n" + "long ".repeat(3000) + "needle here\n" + "end\n".repeat(25)]],
  ["src/short.ts", ["", source("short", 6)]],
  ["src/tiny.ts", ["", source("tiny", 6)]],
  ["src/hebrew.ts", ["", source("greeting", 200).replaceAll("cents: number", 'words = "שלום לכל העולם"')]],
  ["src/conflict.ts", ["", `${source("mine", 2)}<<<<<<< HEAD\nconst rate = 2;\n=======\nconst rate = 3;\n>>>>>>> main\n${source("yours", 2)}`]],
]);
const reads = { failing: params.has("fail"), held: false, waiting: [] as (() => void)[], count: 0 };

/** The list of Changes. `src/refunds.ts` isn't in it with its lines: they are
 *  a read of their own. */
function changedFile(path: string): ChangedFile {
  const [before, after] = texts.get(path)!;
  const unread = path === "src/refunds.ts" || path.startsWith("src/item");
  if (path === "src/conflict.ts")
    return { path, status: "conflicted", staged: false, binary: false, additions: 0, deletions: 0, patch: "" } as ChangedFile;
  const count = after.split("\n").length - 1;
  return {
    path, status: before ? "modified" : unread ? "untracked" : "added", staged: false, binary: false,
    additions: before ? 1 : count, deletions: before ? 1 : 0, isNewFile: !before,
    patch: unread ? "" : git(path, before, after), hash: unread ? `refunds-${after.length}-${after.slice(0, 40)}` : undefined,
  } as ChangedFile;
}
const LISTS: Record<string, string[]> = {
  retry: ["src/short.ts", "src/refunds.ts"],
  measures: ["src/prices.ts"],
  wrapped: ["src/wrapped.txt"],
  long: ["src/orders.ts", "src/prices.ts", "logo.png", "src/refunds.ts", "src/taxes.ts"],
  short: ["src/short.ts", "src/tiny.ts"],
  conflict: ["src/short.ts", "src/conflict.ts", "src/tiny.ts"],
  folds: ["src/taxes.ts"],
  edited: ["src/orders.ts", "src/taxes.ts"],
};
if (params.get("files") === "many") {
  LISTS.many = Array.from({ length: 200 }, (_, index) => {
    const path = `src/item${index}.ts`;
    texts.set(path, ["", source("price", 25)]);
    return path;
  });
}
const shown = LISTS[params.get("files") ?? "long"];
const picture = { path: "logo.png", status: "modified", staged: false, binary: true, additions: 0, deletions: 0, patch: "Binary files a/logo.png and b/logo.png differ\n" } as ChangedFile;
const list = () => shown.map((path) => (path === picture.path ? picture : changedFile(path)));

class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() { super({ open: async () => { throw new Error("Unexpected fixture bridge wake"); }, workspaces: () => [{ ...workspace }] }); }
  override get status() { return "connected" as const; }
  override statusForWorkspace() { return "connected" as const; }
  override onWorkspaceStatusChange(_folder: string, callback: () => void) { callback(); return () => {}; }
  override async request<T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
    const request = message as { op?: string; params?: { path?: string; filePath?: string; fullContext?: boolean } };
    const path = request.params?.filePath ?? request.params?.path ?? "";
    const text = texts.get(path);
    if (text) {
      if (path.startsWith("src/item")) await new Promise(resolve => setTimeout(resolve, 8));
      reads.count++;
      if (reads.held) await new Promise<void>((resolve) => reads.waiting.push(resolve));
      if (reads.failing) throw new Error("The workspace is asleep.");
    }
    const result = request.op === "codeReview.list" ? { workspaceId: rootPath, threads: [], partial: false }
      : request.op === "file.read" ? { kind: "text", path, content: text?.[1] ?? "" }
      : text ? { patch: git(path, ...text, request.params?.fullContext ? 1_000_000 : 3) } : {};
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}
setActiveBridge(new FixtureBridge());

const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({ workspaceId: rootPath, path: file.path, diffScope: "uncommitted" });
const single = params.get("path") ?? "src/orders.ts";
const singleQuery = { workspaceId: rootPath, cwd: rootPath, path: single, diffScope: "uncommitted" } as WorkspaceFileDiffQuery;
const prime = () => primeWorkspaceFileDiff({ ...singleQuery, fullContext: true }, git(single, ...texts.get(single)!, 1_000_000));
prime();
const review: CodeReviewController = {
  ownerKey: rootPath, commentsAvailable: false, workspaceCommentsAvailable: false, threads: [], drafts: new ReviewDraftStore(),
  loading: false, error: null, refresh: () => {}, operations: {},
} as unknown as CodeReviewController;

let update: (change: () => void) => void = () => {};
let box: HTMLDivElement | null = null;
function Fixture() {
  const [state, setState] = useState({ files: list(), refreshKey: 0, active: true });
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const layout = useDiffStyle();
  box = root;
  update = (change) => flushSync(() => {
    change();
    setState((old) => ({ files: list(), refreshKey: old.refreshKey + 1, active }));
  });
  const [before, after] = texts.get(single)!;
  return (
    <TooltipProvider>
      <DiffWorkerPoolProvider>
        <div className="bg-bg1 text-fg1 fixed inset-0 flex flex-col">
          <div className="flex h-9 shrink-0 items-center gap-2 px-3 text-xs">
            <span className="select-text">Selected lines</span>
            <input aria-label="Field" defaultValue="field words" className="bg-bg2 rounded-sm px-1" />
          </div>
          <div ref={setRoot} className="relative min-h-0 flex-1 overflow-hidden" style={{ visibility: state.active ? "visible" : "hidden" }}>
            {view === "changes" ? (
              <ChangesDiffViewer active={state.active} files={state.files} selected={null} selectionRequest={0}
                workspaceId={rootPath} cwd={rootPath} ownerKey={rootPath} refreshKey={state.refreshKey}
                queryForFile={queryForFile} toolbarContainer={null} />
            ) : view === "file" ? (
              <ReviewDiffView path={single} patch={git(single, before, after)} review={review} active={state.active} diffStyle={layout} />
            ) : view === "source" ? (
              <ReviewSourceView path={single} content={after} review={review} active={state.active} />
            ) : (
              <EditableDiffEditor query={singleQuery} value={after} savedContent={after} isNewFile={false} active={state.active}
                revision={0} refreshKey={0} review={review} diffStyle={layout} onChange={(text) => { texts.set(single, [before, text]); }}
                onSave={() => {}} onTurnOffDiffView={() => {}} scrollMemoryKey="diff-selection" />
            )}
            {view !== "changes" && <AddToChatPopup root={root} active={state.active} path={single} />}
          </div>
        </div>
        <Toaster />
      </DiffWorkerPoolProvider>
    </TooltipProvider>
  );
}

let active = true;
const fixture = {
  /** An agent's edit of one file, then the list that follows it. */
  edit: (path: string, change: "above" | "below" | "inside" | "rename", line = 1) => update(() => {
    const [before, after] = texts.get(path)!;
    const lines = after.split("\n");
    if (change === "inside") lines[line - 1] = "// rewritten by an agent";
    else lines.splice(change === "above" ? 0 : lines.length - 1, 0, "// one", "// two", "// three");
    texts.set(path, [before, lines.join("\n")]);
    invalidateWorkspaceFileData(rootPath);
    prime();
  }),
  refresh: () => update(() => {}),
  show: (next: boolean) => update(() => { active = next; }),
  layout: (next: "unified" | "split") => setDiffStyle(next),
  hold: () => { reads.held = true; },
  fail: (failing = true) => { reads.failing = failing; },
  release: () => { reads.held = false; for (const resume of reads.waiting.splice(0)) resume(); },
  waiting: () => reads.waiting.length,
  reads: () => reads.count,
  text: (path: string) => texts.get(path)![1],
  before: (path: string) => texts.get(path)![0],
  /** What "Add to chat" would name. */
  named: () => {
    const lines = box && readCodeSelection(box);
    return lines && { start: lines.start, end: lines.end, removed: lines.removed };
  },
};
export type DiffSelectionFixture = typeof fixture;
Object.assign(window, { diffSelection: fixture });
createRoot(document.getElementById("root")!).render(<Fixture />);
