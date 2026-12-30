import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrowserSessionNotice } from "@zeros/protocol/browser-tools";
import { agentDownloadResult, agentDownloadSource } from "../browser/agent-downloads";
import { BrowserDownloads } from "../browser/downloads";
import { BrowserPauseGate } from "../browser/take-over";

// The Browser service needs a live Electron runtime to import, so its own
// source for Stop, Take over and a download runs here on the real engine.
const source = ts.createSourceFile(
  "service.ts",
  readFileSync(new URL("../browser/service.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
function declaration(name: string): string {
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(source);
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) found = `const ${node.getText(source)};`;
    if (found === null) ts.forEachChild(node, visit);
  };
  visit(source);
  if (found === null) throw new Error(`service.ts no longer declares ${name}`);
  return found;
}

let root: string;
let downloads: BrowserDownloads;
let notices: BrowserSessionNotice[];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-take-over-"));
  notices = [];
  downloads = new BrowserDownloads({
    savingRoot: join(root, "saving"),
    setting: { read: async () => ({ permission: "always", folder: join(root, "Downloads") }) },
    downloadsFolder: () => join(root, "Downloads"),
    mark: async () => undefined,
  });
});
afterEach(async () => {
  downloads.dispose();
  await rm(root, { recursive: true, force: true });
});

function agentPage() {
  const record = {
    id: "browser-1", interruptionGeneration: 0, interruption: "stop", pause: new BrowserPauseGate(),
    lease: null as null | Record<string, unknown>,
  };
  const webContents = { isDestroyed: () => false, stop: vi.fn(), executeJavaScript: async () => undefined, focus: vi.fn() };
  const window = {};
  const lease = {
    view: { webContents }, actor: "agent", status: "working", confirmationDepth: 0, userInputGeneration: 0,
    documentUrl: "http://localhost:3000/", attachedTo: window, parkingWindow: window,
    downloads: [] as unknown[], downloadsNotSaved: [] as unknown[],
    downloadSource: agentDownloadSource({
      sessionId: "browser-1",
      page: () => ({ url: "http://localhost:3000/", title: "Orders" }),
      isNewClick: () => true,
      downloads: () => downloads,
      ask: async () => true,
      notice: (notice) => { notices.push(notice); },
      keep: (name) => join(root, `kept-${name}`),
    }),
  };
  record.lease = lease;
  let handled: Promise<void> | undefined;
  const sandbox: Record<string, unknown> = {
    context: { options: { downloads, artifactRoot: root } },
    options: { downloads, artifactRoot: root },
    record, lease, view: lease.view,
    trackHostAction: (_lease: unknown, action: Promise<void>) => { handled = action; },
    records: new Map([[record.id, record]]),
    confirmations: { clearSession: () => undefined },
    isBrowserProductId: () => true,
    browserTakeOverAllowed: () => true,
    agentPointerCleanupScript: () => "",
    agentWorkingOverlayScript: () => "",
    publishState: () => undefined,
    touchRecord: () => undefined,
    recordTrace: () => undefined,
    redactDiagnosticUrl: (url: string) => url,
    pruneBrowserDownloads: async () => undefined,
    agentDownloadResult,
  };
  vm.runInNewContext(
    ts.transpileModule(
      [
        declaration("stopBrowserAction"), declaration("takeOver"), declaration("handleBrowserDownload"), declaration("onDownload"),
        "Object.assign(globalThis, { stopBrowserAction, takeOver, onDownload });",
      ].join("\n"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    sandbox,
  );
  return {
    lease,
    takeOver: () => (sandbox.takeOver as (id: string) => boolean)(record.id),
    stop: () => (sandbox.stopBrowserAction as (id: string) => boolean)(record.id),
    /** Main hears of a download, `from` a window or none. */
    download: (item: unknown, from: unknown = webContents) => {
      (sandbox.onDownload as (...args: unknown[]) => void)({}, item, from);
      return handled;
    },
  };
}

/** Loads until the test says it is whole. */
class LoadingItem extends EventEmitter {
  path = "";
  loading = false;
  cancelled = false;
  getFilename = () => "report.csv";
  getURL = () => "http://localhost:3000/report.csv";
  getTotalBytes = () => 6;
  getReceivedBytes = () => 6;
  getMimeType = () => "text/csv";
  hasUserGesture = () => true;
  canResume = () => true;
  setSavePath = (path: string) => { this.path = path; };
  pause = () => undefined;
  resume = () => { this.loading = true; };
  cancel = () => {
    this.cancelled = true;
    this.emit("done", {}, "cancelled");
  };
  complete() {
    writeFileSync(this.path, "report");
    this.emit("done", {}, "completed");
  }
}

describe("a download of the agent's page that is loading", () => {
  it("goes on after Take over, and both get their file", async () => {
    const page = agentPage();
    const item = new LoadingItem();
    const handled = page.download(item);
    await vi.waitFor(() => expect(item.loading).toBe(true));
    expect(page.takeOver()).toBe(true);
    expect(item.cancelled).toBe(false);
    item.complete();
    await handled;
    expect(await readFile(join(root, "Downloads", "report.csv"), "utf8")).toBe("report");
    expect(page.lease.downloads).toMatchObject([
      { path: join(root, "kept-report.csv"), savedTo: join(root, "Downloads", "report.csv") },
    ]);
    expect(notices.at(-1)).toMatchObject({ kind: "download", state: "done" });
  });

  it("is taken when its page moved on before the server answered, and never from another window", async () => {
    const page = agentPage();
    const item = new LoadingItem();
    const handled = page.download(item, null);
    await vi.waitFor(() => expect(item.loading).toBe(true));
    item.complete();
    await handled;
    expect(page.lease.downloads).toHaveLength(1);
    const other = new LoadingItem();
    page.download(other, { other: "window" });
    expect(other.cancelled).toBe(true);
  });

  it("ends with Stop", async () => {
    const page = agentPage();
    const item = new LoadingItem();
    const handled = page.download(item);
    await vi.waitFor(() => expect(item.loading).toBe(true));
    expect(page.stop()).toBe(true);
    await handled;
    expect(item.cancelled).toBe(true);
    expect(page.lease.downloads).toEqual([]);
    expect(notices.at(-1)).toMatchObject({ kind: "download", state: "cancelled" });
  });
});
