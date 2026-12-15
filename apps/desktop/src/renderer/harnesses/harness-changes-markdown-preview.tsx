// Browser fixture: the real Changes stream with a new Markdown file (opens in
// Preview), a modified one (opens on its diff) and a source file.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createTwoFilesPatch } from "diff";
import { createRoot } from "react-dom/client";
import type { BridgeMessage } from "../platform/bridge/messages";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { Workspace } from "../platform/git";
import { DiffWorkerPoolProvider } from "../shell/workbench/diff-worker-pool";
import { ChangesDiffViewer } from "../shell/workbench/tabs/changes-diff-viewer";
import type { ChangedFile } from "../shell/workbench/tabs/changes-parse";
import { primeWorkspaceFileDiff, type WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { TooltipProvider } from "../shared/ui/primitives";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
// `?cloud` runs the same stream for a cloud workspace key.
const rootPath = params.has("cloud")
  ? "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"
  : "/local/md";
const workspace = { id: rootPath, path: rootPath, repoRoot: rootPath, repoSlug: "md", baseBranch: "main" } as Workspace;
class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() { super({ open: async () => { throw new Error("wake"); }, workspaces: () => [{ ...workspace }] }); }
  override get status() { return "connected" as const; }
  override statusForWorkspace() { return "connected" as const; }
  override onWorkspaceStatusChange(_f: string, cb: () => void) { cb(); return () => {}; }
  override async request<T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
    const request = message as { op?: string };
    const result = request.op === "codeReview.list" ? { workspaceId: rootPath, threads: [], partial: false } : {};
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
const files: ChangedFile[] = [
  { path: "apps/web/src/lib/currency.ts", status: "modified", additions: 1, deletions: 1, binary: false, patch: git("apps/web/src/lib/currency.ts", before, after) },
  { path: "docs/guides/payments.md", status: "added", additions: 16, deletions: 0, binary: false, isNewFile: true, patch: git("docs/guides/payments.md", "", doc) },
  { path: "README.md", status: "modified", additions: 1, deletions: 1, binary: false, patch: git("README.md", oldReadme, newReadme) },
];
const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({ workspaceId: rootPath, path: file.path, diffScope: "uncommitted" });
primeWorkspaceFileDiff({ ...queryForFile(files[2]), fullContext: true }, git("README.md", oldReadme, newReadme, 1000));
createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <DiffWorkerPoolProvider>
      <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column" }} className="bg-bg1">
        <ChangesDiffViewer active files={files} selected={null} selectionRequest={0}
          workspaceId={rootPath} cwd={rootPath} ownerKey={rootPath} refreshKey={0}
          queryForFile={queryForFile} toolbarContainer={null} />
      </div>
    </DiffWorkerPoolProvider>
  </TooltipProvider>,
);
