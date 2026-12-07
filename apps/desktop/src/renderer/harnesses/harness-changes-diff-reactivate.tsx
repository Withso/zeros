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
import type { WorkspaceFileDiffQuery } from "../shell/workspace-file-data-cache";
import { TooltipProvider } from "../shared/ui/primitives";

// A retained Workbench keeps its Changes diff mounted while another workspace
// is shown and flips `active`. With unchanged files, that flip must not make
// the virtualizer re-render and re-measure every visible diff.
const rootPath = "/local/reactivate";
const workspace = { id: rootPath, path: rootPath, repoRoot: rootPath, repoSlug: "reactivate-fixture", baseBranch: "main" } as Workspace;

class FixtureBridge extends WorkspaceRuntimeClient {
  constructor() {
    super({ open: async () => { throw new Error("Unexpected fixture bridge wake"); }, workspaces: () => [{ ...workspace }] });
  }
  override get status() { return "connected" as const; }
  override statusForWorkspace() { return "connected" as const; }
  override onWorkspaceStatusChange(_folder: string, callback: () => void) { callback(); return () => {}; }
  override async request<T extends BridgeMessage = BridgeMessage>(message: Partial<BridgeMessage> & { type: string }): Promise<T> {
    const request = message as { op?: string };
    const result = request.op === "codeReview.list" ? { workspaceId: rootPath, threads: [], partial: false } : {};
    return { type: "WORKSPACE_RESPONSE", result } as unknown as T;
  }
}
setActiveBridge(new FixtureBridge());

const files: ChangedFile[] = Array.from({ length: 30 }, (_, index) => {
  const path = `src/file-${String(index).padStart(2, "0")}.ts`;
  const before = Array.from({ length: 40 }, (_, line) => `export const value${line} = ${line};`).join("\n") + "\n";
  const after = before.replace("value3 = 3", `value3 = ${index + 100}`).replace("value30 = 30", "value30 = -30");
  return { path, status: "modified", staged: false, additions: 2, deletions: 2, binary: false,
    patch: createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after) };
});
const queryForFile = (file: ChangedFile): WorkspaceFileDiffQuery => ({ workspaceId: rootPath, path: file.path, diffScope: "uncommitted" });

let mutations = 0;
let layoutReads = 0;
const count = <K extends keyof HTMLElement>(key: K) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)!;
  Object.defineProperty(HTMLElement.prototype, key, { ...descriptor, get() { layoutReads += 1; return descriptor.get!.call(this); } });
};
count("offsetHeight");
count("offsetWidth");
const rect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function getBoundingClientRect() { layoutReads += 1; return rect.call(this); };

let setActive: (active: boolean) => void = () => {};
function Harness() {
  const [active, setActiveState] = useState(true);
  setActive = (next) => flushSync(() => setActiveState(next));
  return (
    <TooltipProvider>
      <DiffWorkerPoolProvider>
        <div style={{ position: "fixed", inset: 0, display: "flex", flexDirection: "column", visibility: active ? "visible" : "hidden" }}>
          <ChangesDiffViewer active={active} files={files} selected={null} selectionRequest={0}
            workspaceId={rootPath} cwd={rootPath} ownerKey={rootPath} refreshKey={0}
            queryForFile={queryForFile} toolbarContainer={null} />
        </div>
      </DiffWorkerPoolProvider>
    </TooltipProvider>
  );
}

const root = document.getElementById("root")!;
const kinds = new Map<string, number>();
const observer = new MutationObserver(records => {
  mutations += records.length;
  for (const record of records) {
    const target = record.target as Element;
    const name = `${record.type}:${target.nodeName}${target.id ? "#" + target.id : ""}${record.attributeName ? "@" + record.attributeName : ""}`;
    kinds.set(name, (kinds.get(name) ?? 0) + 1);
  }
});
const observeOptions = { subtree: true, childList: true, characterData: true, attributes: true };
// Pierre renders each diff into a shadow root, which a light-DOM observer misses.
const observeShadowRoots = () => {
  observer.disconnect();
  observer.observe(root, observeOptions);
  for (const node of root.querySelectorAll("*")) if (node.shadowRoot) observer.observe(node.shadowRoot, observeOptions);
};
createRoot(root).render(<Harness />);

const frames = (n: number) => new Promise<void>(resolve => {
  const step = (left: number) => left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
  step(n);
});

(window as unknown as { reactivateFixture: unknown }).reactivateFixture = {
  shadowRoots: () => [...root.querySelectorAll("*")].filter(node => node.shadowRoot).length,
  /** Deactivate then reactivate; report the DOM work each flip caused. */
  async cycle() {
    await frames(4);
    observeShadowRoots();
    mutations = 0; layoutReads = 0; kinds.clear();
    setActive(false);
    await frames(4);
    const hidden = { mutations, layoutReads, kinds: Object.fromEntries(kinds) };
    kinds.clear();
    observeShadowRoots();
    mutations = 0; layoutReads = 0;
    setActive(true);
    await frames(4);
    return { hidden, shown: { mutations, layoutReads, kinds: Object.fromEntries(kinds) } };
  },
};
