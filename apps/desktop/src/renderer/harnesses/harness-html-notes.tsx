// Notes on an HTML file in Files and on an HTML artifact in a chat, side by side: the real viewer and card over files of the
// fixture. The scenario plays the main process (`window.__ZEROS_NATIVE__`); what reaches the chat's message box is kept.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { htmlArtifactPrefix } from "@zeros/protocol/visualize";

import { registerLiveChatFileStager } from "../features/agent/composer-file-attachment-delivery";
import type { RendererContext } from "../features/agent/renderers/types";
import { HtmlArtifactCard } from "../features/agent/renderers/visualization-card";
import type { AgentToolMessage } from "../features/agent/use-agent-session";
import { annotateScreenshot } from "../features/browser/annotate-notes-store";
import { sanitizePickerSelection } from "../features/browser/picker-message-guard";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import { setPrefs } from "../shared/theme/store";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";
import { FileViewer } from "../shell/workbench/tabs/file-viewer";
import type { ViewerMode } from "../shell/workbench/tab-model";
import { loadWorkspaceFileRead } from "../shell/workspace-file-data-cache";
import { useWorkspaceStore } from "../state/workspace-store";

const CWD = "/projects/bakery", CARD_CHAT = "chat-of-the-card", FRONT_CHAT = "chat-in-front";
const params = new URLSearchParams(location.search);
setPrefs({ mode: params.get("theme") === "light" ? "light" : "dark" });

const PAGE = `<!doctype html><html><head><link rel="stylesheet" href="bakery.css"></head><body><main>
  <p class="over">Weekly report</p><h1>Bakery sales</h1><p id="intro">Bread sold best on Saturday. Cakes were quiet until the weekend.</p>
  <table><thead><tr><th>Item</th><th>Sold</th><th>Change</th></tr></thead>
  <tbody><tr><td>Sourdough</td><td>412</td><td>+12%</td></tr><tr><td>Croissant</td><td>388</td><td>+4%</td></tr><tr><td>Lemon cake</td><td>71</td><td>−9%</td></tr></tbody></table>
  <p><button onclick="document.title='ran'">Order flour</button></p></main></body></html>`;
const CSS = `body{margin:0;font:15px/1.6 system-ui;background:floralwhite;color:black}main{max-width:560px;margin:40px auto;padding:0 24px}
  .over{margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:sienna}h1{margin:4px 0 8px;font-size:30px}
  table{width:100%;margin:20px 0;border-collapse:collapse}th,td{padding:8px 0;border-bottom:1px solid wheat;text-align:left}button{padding:8px 14px;border:0;border-radius:8px;background:sienna;color:white;font:inherit}`;
const files = new Map([["reports/bakery.html", PAGE], ["reports/bakery.css", CSS], ["reports/plan.html", "<h1>Plan</h1><p>Hire a baker.</p>"]]);
const reads: string[] = [], sent: Array<{ chat: string; files: Array<{ name: string; text?: string }> }> = [];

setActiveBridge({
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected",
  on: () => () => {},
  onStatusChange: () => () => {},
  request: async ({ op }: { op?: string }) => ({ type: "WORKSPACE_RESPONSE", result: op === "workspace.list" ? [] : {} }),
} as never);
for (const chat of [CARD_CHAT, FRONT_CHAT]) registerLiveChatFileStager(chat, ({ files: staged }) => {
  void Promise.all(staged.map(async (file) => ({ name: file.name, ...(file.type.startsWith("text/") && { text: await file.text() }) }))).then((all) => sent.push({ chat, files: all }));
  return true;
});
useWorkspaceStore.setState({ activeChatId: FRONT_CHAT } as never);

const artifact = params.get("artifact") ?? PAGE.replace('<link rel="stylesheet" href="bakery.css">', `<style>${CSS}</style>`);
const cards = {
  own: { id: "message-1", doc: { version: 1, title: "Bakery sales", html: artifact } },
  file: { id: "message-2", doc: { version: 1, title: "Bakery report", path: "reports/bakery.html" } },
};

function App({ card, path, mode }: { card: keyof typeof cards; path: string; mode: ViewerMode }) {
  const [viewerMode, setViewerMode] = useState<ViewerMode>(mode);
  return (
    <TooltipProvider>
      <main className="bg-bg1 text-fg1 flex h-screen text-sm">
        <section className="w-120 shrink-0 overflow-auto p-4" data-chat="">
          <p className="pb-2">Here is the report on last week.</p>
          <HtmlArtifactCard message={{ id: cards[card].id, rawOutput: htmlArtifactPrefix + JSON.stringify(cards[card].doc) } as AgentToolMessage}
            ctx={{ chatId: CARD_CHAT, attachmentCwd: CWD } as RendererContext} />
        </section>
        <section className="border-border1 min-w-0 flex-1 border-l" data-workbench-frame="files">
          <FileViewer tabId="files-1" active cwd={CWD} path={path} workspaceId={null} refreshKey={0} viewerMode={viewerMode}
            onViewerModeChange={setViewerMode} fileEditor headerBorder denseHeader />
        </section>
      </main>
    </TooltipProvider>
  );
}

const root = createRoot(document.getElementById("root")!);
let turn = 0;
const harness = {
  sent, reads,
  /** What main answers for a file. */
  read: ({ path }: { path: string }) => {
    const content = files.get(path);
    reads.push(path);
    return content === undefined ? { kind: "error", path, bytes: 0, error: "file no longer exists on disk" } : { kind: "text", path, bytes: content.length, content };
  },
  show: (card: keyof typeof cards = "own", path = "reports/bakery.html", mode: ViewerMode = "preview") =>
    flushSync(() => root.render(<App key={(turn += 1)} card={card} path={path} mode={mode} />)),
  /** The agent changed a file. */
  write: async (path: string, content: string) => { files.set(path, content); await loadWorkspaceFileRead({ cwd: CWD, path, contentRevision: 0 }, { force: true }); },
  /** Whether the app has the picture of a part that a note names. */
  pictured: (item: string) => annotateScreenshot(item) !== undefined,
  /** Whether what a page says of a click has the right shape. */
  takes: (payload: unknown) => sanitizePickerSelection(payload, { origin: "null", viewport: { width: 800, height: 600 }, closedOff: true }) !== null,
  page: PAGE,
};
declare global {
  interface Window { htmlNotes: typeof harness }
}
window.htmlNotes = harness;
harness.show();
