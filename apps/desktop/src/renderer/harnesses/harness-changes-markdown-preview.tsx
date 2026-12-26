// Browser fixture: the real Changes stream with a new Markdown file and a new
// SVG (open in Preview), a modified one of each (open on their diff) and a
// source file. `changesFixture` refreshes the list and holds or fails its reads.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createTwoFilesPatch } from "diff";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { BridgeMessage } from "../platform/bridge/messages";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { Workspace } from "../platform/git";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { ChangesDiffViewer } from "../shell/workbench/tabs/changes-diff-viewer";
import type { ChangedFile } from "../shell/workbench/tabs/changes-parse";
import { invalidateWorkspaceFileData, primeWorkspaceFileDiff, type WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { TooltipProvider } from "../shared/ui/primitives";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
// `?cloud` runs the same stream for a cloud workspace key.
const rootPath = params.has("cloud")
  ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
  : "/local/md";
const workspace = { id: rootPath, path: rootPath, repoRoot: rootPath, repoSlug: "md", baseBranch: "main" } as Workspace;
const reads = { waiting: [] as (() => void)[], held: false, failing: false, fill: "seagreen" };
const badge = (fill: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80">\n  <rect width="120" height="80" rx="16" fill="${fill}"/>\n</svg>\n`;
class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() { super({ open: async () => { throw new Error("wake"); }, workspaces: () => [{ ...workspace }] }); }
  override get status() { return "connected" as const; }
  override statusForWorkspace() { return "connected" as const; }
  override onWorkspaceStatusChange(_f: string, cb: () => void) { cb(); return () => {}; }
  override async request<T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
    const request = message as { op?: string; params?: { path?: string; filePath?: string; fullContext?: boolean } };
    const svg = request.params?.path === "assets/broken.svg" ? "<svg" : badge(reads.fill);
    if (request.op === "file.read" && reads.held) await new Promise<void>((resolve) => reads.waiting.push(resolve));
    if (request.op === "file.read" && reads.failing) throw new Error("The workspace is asleep.");
    if (request.params?.filePath === "assets/logo.svg") {
      if (request.params.fullContext && reads.failing) throw new Error("The workspace is asleep.");
      return { type: "WORKSPACE_RESPONSE", result: { patch: logoPatch(request.params.fullContext ? 1000 : 3) } } as unknown as T;
    }
    const result = request.op === "codeReview.list" ? { workspaceId: rootPath, threads: [], partial: false }
      // The engine reads an SVG as an image.
      : request.op === "file.read" ? { kind: "image", path: request.params?.path, bytes: svg.length, dataUrl: `data:image/svg+xml;base64,${btoa(svg)}` } : {};
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}
setActiveBridge(new FixtureBridge());
const before = "export const a = 1;\nexport const b = 2;\n";
const after = "export const a = 1;\nexport const b = 3;\n";
const doc = "---\ntitle: Payments\ntags: [checkout, payments]\n---\n# Payments\n\nAtlas charges cards through the payment provider's hosted fields, so card numbers never reach our servers.\n\n## Amounts\n\n- Every amount is an integer number of **cents**.\n- Each order keeps its own `currency`.\n\n```ts\nformatAmount(cents, currency);\n```\n";
const oldReadme = "# Readme\n\nOld intro.\n\nMore text.\n";
const newReadme = "# Readme\n\nNew intro with a [link](docs/guides/payments.md).\n\nMore text.\n";
const git = (path: string, a: string, b: string, context = 3) => {
  const body = createTwoFilesPatch(a ? `a/${path}` : "/dev/null", `b/${path}`, a, b, undefined, undefined, { context }).split("\n").slice(2).join("\n");
  return `diff --git a/${path} b/${path}\n${a ? "" : "new file mode 100644\n"}${body}`;
};
const logoPatch = (context: number) => git("assets/logo.svg", badge("tomato"), badge("goldenrod"), context);
const files: ChangedFile[] = [
  { path: "apps/web/src/lib/currency.ts", status: "modified", additions: 1, deletions: 1, binary: false, patch: git("apps/web/src/lib/currency.ts", before, after) },
  { path: "docs/guides/payments.md", status: "added", additions: 16, deletions: 0, binary: false, isNewFile: true, patch: git("docs/guides/payments.md", "", doc) },
  { path: "README.md", status: "modified", additions: 1, deletions: 1, binary: false, patch: git("README.md", oldReadme, newReadme) },
  { path: "assets/badge.svg", status: "untracked", additions: 3, deletions: 0, binary: false, isNewFile: true, hash: "badge-seagreen", patch: "" },
  { path: "assets/broken.svg", status: "untracked", additions: 1, deletions: 0, binary: false, isNewFile: true, hash: "broken", patch: "" },
  { path: "assets/mark.svg", status: "modified", additions: 1, deletions: 1, binary: false, patch: git("assets/mark.svg", badge("tomato"), badge("royalblue")) },
  // Its patch isn't in the list: the diff is one read and the picture's source another.
  { path: "assets/logo.svg", status: "modified", additions: 1, deletions: 1, binary: false, hash: "logo", patch: "" },
];
const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({ workspaceId: rootPath, path: file.path, diffScope: "uncommitted" });
primeWorkspaceFileDiff({ ...queryForFile(files[2]), fullContext: true }, git("README.md", oldReadme, newReadme, 1000));
primeWorkspaceFileDiff({ ...queryForFile(files[5]), fullContext: true }, git("assets/mark.svg", badge("tomato"), badge("royalblue"), 1000));
function Fixture() {
  const [list, setList] = useState({ files, refreshKey: 0 });
  Object.assign(window, {
    changesFixture: {
      waiting: () => reads.waiting.length,
      release: () => { reads.held = false; for (const resume of reads.waiting.splice(0)) resume(); },
      /** Reads answer again, as when the workspace is back. */
      answer: () => { reads.failing = false; },
      /** The next list of Changes, as after an agent's edit; its reads wait for `release`. */
      refresh: (next: { failing?: boolean; fill?: string } = {}) => {
        reads.held = true;
        reads.failing = next.failing === true;
        reads.fill = next.fill ?? reads.fill;
        invalidateWorkspaceFileData(rootPath);
        flushSync(() => setList((old) => ({
          files: old.files.map((file) => file.path === "assets/badge.svg" ? { ...file, hash: `badge-${reads.fill}` } : { ...file }),
          refreshKey: old.refreshKey + 1,
        })));
      },
    },
  });
  return (
    <TooltipProvider>
      <DiffWorkerPoolProvider>
        <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }} className="bg-bg1">
          <ChangesDiffViewer active files={list.files} selected={null} selectionRequest={0}
            workspaceId={rootPath} cwd={rootPath} ownerKey={rootPath} refreshKey={list.refreshKey}
            queryForFile={queryForFile} toolbarContainer={null} />
        </div>
      </DiffWorkerPoolProvider>
    </TooltipProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
