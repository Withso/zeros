import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as refreshRules from "../pr-status-refresh";
import { isCloudWorkspace, parseCloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { documentIsForeground, pollAtCadence } from "../../../shared/lib/element-activity";
import { CloudPrStatusReads } from "../cloud-pr-status-reads";
import { invalidateWorkspacePrRefs, workspacePrRefVersion } from "../pr-ref-version";

vi.mock("react", () => ({ useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }));
import { useDocumentActive } from "../../../state/use-document-active";

// Execute the real passive effects and their owner gate; actions and visual
// derivation are covered separately. Keeping imported helpers real preserves
// terminal-state, age, execution and cancellation semantics in this harness.
const source = ts.createSourceFile("pr-status-island.tsx", readFileSync(new URL("../pr-status-island.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const effects: string[] = [], declarations: string[] = [];
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && ["livePr", "rememberIslandData", "islandReadWindow", "reconcilePrRow"].includes(node.name?.text ?? "")) declarations.push(node.getText(source));
  if (ts.isVariableDeclaration(node) && ["local", "cloudDocument", "scope", "refsVersion", "nativeReads", "foreground", "observing", "ISLAND_FRESH_MS", "MAX_PR_ISLAND_SNAPSHOTS"].includes(node.name.getText(source)))
    declarations.push(`const ${node.getText(source)};`);
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect") {
    const body = node.arguments[0]?.getText(source) ?? "";
    if (["classifyPrStatusEffectTrigger", "requestExternalRefresh", "checkingRetryRef.current.tries", "githubTickAt"].some(marker => body.includes(marker))) effects.push(body);
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (effects.length !== 4) throw new Error("PR island passive effect coverage changed");
const code = ts.transpileModule(`${declarations.join("\n")}\nglobalThis.disposers = [${effects.map(effect => `(${effect})()`).join(",")}].filter(Boolean);`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
let page: EventTarget & { visibilityState: string; hasFocus: () => boolean };
let focused: boolean;
let cloudPrReads: CloudPrStatusReads;
let reconciledCloudPrReads: WeakSet<object>;
let cloudScope = "0";
const cleanups: Array<() => void> = [];
function unmount() { for (const cleanup of cleanups.splice(0)) cleanup(); }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000); focused = true;
  cloudPrReads = new CloudPrStatusReads();
  reconciledCloudPrReads = new WeakSet();
  cloudScope = "0";
  page = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => focused });
  vi.stubGlobal("document", page); vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval }));
});
afterEach(() => { unmount(); expect(vi.getTimerCount()).toBe(0); vi.useRealTimers(); vi.unstubAllGlobals(); });
function mount(path = "/personal/project", id = "personal-workspace", rawKind = "ready", cache = new Map(),
  options: { refreshKey?: number; forceRefreshAt?: number; failed?: boolean; reads?: ReturnType<typeof vi.fn>[];
    prState?: string; sync?: ReturnType<typeof vi.fn>; cloudStatus?: string; liveMs?: number; githubTickAt?: number } = {}) {
  const reads = options.reads ?? [vi.fn(async () => null), vi.fn(async () => null),
    vi.fn(async () => { if (options.failed) throw new Error("unavailable"); return { number: 42, state: "ready" }; }), vi.fn(async () => null)];
  const setLive = vi.fn();
  const context = {
    ...refreshRules, useDocumentActive, documentIsForeground, pollAtCadence, isCloudWorkspace, parseCloudScopedId,
    cloudPrLiveCadenceMs: () => options.liveMs ?? null,
    document, window, Date, Promise, cloudPrReads, reconciledCloudPrReads, workspacePrRefVersion, cloudPrRefVersion: workspacePrRefVersion,
    useCloudGithubPrDocument: () => ({ status: options.cloudStatus ?? "ready" }),
    useCloudGithubPrScope: () => cloudScope, cloudGithubPrScope: () => cloudScope,
    workspace: { id, path, repoRoot: path, prState: options.prState ?? "ready", repoSlug: "repo", prNumber: 42 },
    active: true, localDesktop: true, prNumber: 42, dataKey: `${id}#42`, refreshKey: options.refreshKey ?? 1, forceRefreshAt: options.forceRefreshAt ?? 0,
    activationKeyRef: { current: null }, lastRequestAtRef: { current: 0 }, githubTickAt: options.githubTickAt ?? 0, setGithubTickAt: vi.fn(), activeRef: { current: true }, cloudPrReadWindowMs: (ms: number) => ms - 100, lastKnownData: cache,
    reconcileAttempts: new Map(), CLOUD_PR_SERVER_FRESH_MS: 30_000, RECONCILE_RETRY_MS: 60_000,
    statusForGeneration: reads[0], changeCountsForGeneration: reads[1], ghPrGet: reads[2], ghPrChecks: reads[3],
    ghPrSync: options.sync ?? vi.fn(async () => null), notifyWorkspacesChanged: vi.fn(), setLive, setForceRefreshAt: vi.fn(),
    checkingRetryRef: { current: { key: "", tries: 0 } }, stabilityKey: id, rawKind,
    disposers: [] as Array<() => void>,
  };
  vm.runInNewContext(code, context); cleanups.push(...context.disposers);
  return { reads, setLive, cache, setForceRefreshAt: context.setForceRefreshAt, setGithubTickAt: context.setGithubTickAt };
}

describe("Local PR island activity", () => {
  it("refreshes an acknowledged cloud ref change without dropping the confirmed row", async () => {
    const id = "cloud://organization/refs", cache = new Map();
    const first = mount(id, id, "ready", cache);
    await vi.advanceTimersByTimeAsync(0); unmount();
    const confirmed = cache.get(`${id}#42`);
    invalidateWorkspacePrRefs([id]);
    mount(id, id, "ready", cache, { refreshKey: 2, reads: first.reads });
    expect(cache.get(`${id}#42`).pr).toBe(confirmed.pr);
    expect(cache.get(`${id}#42`).checks).toBe(confirmed.checks);
    expect(cache.get(`${id}#42`).status).toBe(confirmed.status);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reads[2]).toHaveBeenCalledTimes(2);
    expect(first.reads[3]).toHaveBeenCalledTimes(2);
  });
  it.each(["refs", "explicit"])("joins the unfinished GitHub observation after %s refresh and remount", async trigger => {
    const id = "cloud://organization/remount", cache = new Map();
    const first = mount(id, id, "ready", cache);
    await vi.advanceTimersByTimeAsync(0); unmount();
    let finish!: (value: unknown) => void;
    first.reads[2].mockResolvedValue({ number: 42, state: "draft" });
    first.reads[3].mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    if (trigger === "refs") invalidateWorkspacePrRefs([id]);
    else await vi.advanceTimersByTimeAsync(31_000);
    const refreshKey = trigger === "refs" ? 2 : 1;
    mount(id, id, "ready", cache, { refreshKey, forceRefreshAt: Date.now(), reads: first.reads });
    await vi.advanceTimersByTimeAsync(0); unmount();
    mount(id, id, "ready", cache, { refreshKey, reads: first.reads });
    finish(null); await vi.advanceTimersByTimeAsync(0);
    expect(cache.get(`${id}#42`).pr.state).toBe("draft");
    expect(first.reads[2]).toHaveBeenCalledTimes(2);
  });
  it.each(["refs", "explicit"])("joins unfinished Git state after %s refresh and remount", async trigger => {
    const id = "cloud://organization/remount-git", cache = new Map();
    const first = mount(id, id, "ready", cache);
    await vi.advanceTimersByTimeAsync(0); unmount();
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    first.reads[0].mockReturnValue(pending);
    if (trigger === "refs") invalidateWorkspacePrRefs([id]);
    else await vi.advanceTimersByTimeAsync(31_000);
    const refreshKey = trigger === "refs" ? 2 : 1;
    mount(id, id, "ready", cache, { refreshKey, forceRefreshAt: Date.now(), reads: first.reads });
    await vi.advanceTimersByTimeAsync(0); unmount();
    mount(id, id, "ready", cache, { refreshKey, reads: first.reads });
    const status = { branch: "topic", ahead: 2 };
    finish(status); await vi.advanceTimersByTimeAsync(0);
    expect(cache.get(`${id}#42`).status).toBe(status);
    expect(first.reads[2]).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["/personal/project", "personal-workspace"],
    ["/organization/project", "organization-workspace"],
    ["cloud://organization/workspace", "cloud://organization/workspace"],
  ])("publishes Git status while checks are still pending for %s", async (path, id) => {
    let finish!: (value: unknown) => void;
    const status = { branch: "topic", ahead: 1 }, counts = { all: 2 };
    const reads = [vi.fn(async () => status), vi.fn(async () => counts),
      vi.fn(async () => ({ number: 42, state: "ready" })), vi.fn(() => new Promise(resolve => { finish = resolve; }))];
    const { cache } = mount(path, id, "ready", new Map(), { reads });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(cache.get(`${id}#42`)).toMatchObject({ status, counts, checks: null });
    } finally { finish(null); await vi.advanceTimersByTimeAsync(0); }
  });
  it.each([
    ["/personal/project", "hidden"], ["/personal/project", "blurred"],
    ["/organization/project", "hidden"], ["/organization/project", "blurred"],
  ])("starts no native reads or timers for %s while %s", async (path, mode) => {
    if (mode === "hidden") page.visibilityState = "hidden";
    else focused = false;
    const { reads } = mount(path); await vi.advanceTimersByTimeAsync(60_000);
    console.info(JSON.stringify({ mode, path, nativeReads: reads.reduce((n, read) => n + read.mock.calls.length, 0), timers: vi.getTimerCount() }));
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("retains confirmed data during blur and stops the checking retry", async () => {
    const first = mount(); await vi.advanceTimersByTimeAsync(0); unmount();
    const confirmed = first.cache.get("personal-workspace#42");
    focused = false;
    const hidden = mount(undefined, undefined, "checking", first.cache);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hidden.cache.get("personal-workspace#42")).toBe(confirmed);
    expect(hidden.setLive).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["hidden", "blurred"])("starts no cloud reads or timers while %s", async mode => {
    if (mode === "hidden") page.visibilityState = "hidden";
    else focused = false;
    const { reads } = mount("/physical/checkout", "cloud://organization/workspace");
    await vi.advanceTimersByTimeAsync(60_000);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([false, true])("bounds cloud GitHub reads across Git refreshes (failed=%s), while keeping Git state fresh", async failed => {
    const id = "cloud://organization/workspace", cache = new Map();
    const first = mount(id, id, "ready", cache, { failed });
    await vi.advanceTimersByTimeAsync(1_000); unmount();
    for (let refreshKey = 2; refreshKey <= 30; refreshKey++) {
      mount(id, id, "ready", cache, { refreshKey, reads: first.reads });
      await vi.advanceTimersByTimeAsync(1_000); unmount();
    }
    expect(first.reads[0]).toHaveBeenCalledTimes(30);
    expect(first.reads[1]).toHaveBeenCalledTimes(30);
    expect(first.reads[2]).toHaveBeenCalledOnce();
    expect(first.reads[3]).toHaveBeenCalledOnce();
  });
  it("ticks the GitHub lane at Conductor's 5 s cadence for a cloud PR this Mac reads itself, and only while focused", async () => {
    const id = "cloud://organization/live";
    const { setGithubTickAt, setForceRefreshAt } = mount(id, id, "ready", new Map(), { liveMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setGithubTickAt).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(setGithubTickAt).toHaveBeenCalledTimes(2);
    // A tick is not a forced round: the Git read is not restarted.
    expect(setForceRefreshAt).not.toHaveBeenCalled();
    focused = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(setGithubTickAt).toHaveBeenCalledTimes(2);
  });
  it("reads only GitHub on a cadence tick, not the VM's Git state", async () => {
    const id = "cloud://organization/github-only", cache = new Map();
    const first = mount(id, id, "ready", cache);
    await vi.advanceTimersByTimeAsync(0); unmount();
    first.reads.forEach(read => read.mockClear());
    vi.setSystemTime(Date.now() + 31_000);
    mount(id, id, "ready", cache, { reads: first.reads, githubTickAt: Date.now(), liveMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reads[0]).not.toHaveBeenCalled();
    expect(first.reads[1]).not.toHaveBeenCalled();
    expect(first.reads[2]).toHaveBeenCalledOnce();
  });
  it("keeps the slow poll for a cloud PR read through the control plane", async () => {
    const id = "cloud://organization/server";
    const { setForceRefreshAt } = mount(id, id, "ready", new Map());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(setForceRefreshAt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setForceRefreshAt).toHaveBeenCalledOnce();
  });
  it("reads published PR status while the cloud VM is stopped without asking it for Git state", async () => {
    const id = "cloud://organization/workspace";
    const { reads, setLive } = mount(id, id, "ready", new Map(), { cloudStatus: "stopped" });
    await vi.advanceTimersByTimeAsync(0);
    expect(reads[0]).not.toHaveBeenCalled();
    expect(reads[1]).not.toHaveBeenCalled();
    expect(reads[2]).toHaveBeenCalledOnce();
    expect(reads[3]).toHaveBeenCalledOnce();
    expect(setLive).toHaveBeenLastCalledWith({ key: `${id}#42`, data: expect.objectContaining({ githubLoaded: true, refreshing: false }) });
  });
  it("does not publish a late PR result after the cloud connection is replaced", async () => {
    const id = "cloud://organization/workspace";
    let finish!: (value: unknown) => void;
    const reads = [vi.fn(async () => null), vi.fn(async () => null),
      vi.fn(() => new Promise(resolve => { finish = resolve; })), vi.fn(async () => null)];
    const { setLive, cache } = mount(id, id, "ready", new Map(), { reads });
    await vi.advanceTimersByTimeAsync(0);
    const before = cache.get(`${id}#42`), publications = setLive.mock.calls.length;
    cloudScope = "1";
    finish({ number: 42, state: "ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(setLive).toHaveBeenCalledTimes(publications);
    expect(cache.get(`${id}#42`)).toBe(before);
    expect(before.pr).toBeNull();
  });
  it("does not repeat a failed durable reconciliation for every reuse of a cloud PR observation", async () => {
    const id = "cloud://organization/workspace", cache = new Map();
    const sync = vi.fn(async () => { throw new Error("unavailable"); });
    const first = mount(id, id, "ready", cache, { prState: "draft", sync });
    await vi.advanceTimersByTimeAsync(1_000); unmount();
    for (let refreshKey = 2; refreshKey <= 30; refreshKey++) {
      mount(id, id, "ready", cache, { refreshKey, prState: "draft", sync, reads: first.reads });
      await vi.advanceTimersByTimeAsync(1_000); unmount();
    }
    expect(first.reads[0]).toHaveBeenCalledTimes(30);
    expect(first.reads[2]).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledOnce();
    mount(id, id, "ready", cache, { refreshKey: 31, prState: "draft", sync, reads: first.reads });
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).toHaveBeenCalledTimes(2);
  });
});
