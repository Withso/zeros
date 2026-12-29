import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { CloudV2SetupStatusSchema, type CloudV2SetupStatus } from "@zeros/protocol/cloud-v2-relay";
import { WorkspaceSetup, type SetupRunner } from "../setup";
import { setupDetails, setupNotice, setupOutput } from "../setup-notices";
import { config } from "../../__tests__/worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: { repository?: string; script?: string; runner?: SetupRunner; report?: (status: CloudV2SetupStatus) => Promise<void> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "worker-setup-status-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const reports: CloudV2SetupStatus[] = [];
  const report = options.report ?? (async (status: CloudV2SetupStatus) => { reports.push(status); });
  let idle!: () => void;
  const settled = new Promise<void>(resolve => { idle = resolve; });
  const setup: WorkspaceSetup = new WorkspaceSetup({ directory, workspace: { ...config.workspace, repository: options.repository ?? config.workspace.repository, checkoutPath: directory, setup: options.script ?? "true" },
    gitEnvironment: {}, runner: options.runner, report, activity: () => { if (!setup.busy) idle(); } });
  cleanups.push(() => setup.dispose());
  const statusDirectory = join(directory, "workspace-setup");
  return { directory, setup, reports, settled, statusDirectory, statusPath: join(statusDirectory, `${config.workspace.id}.json`) };
}

it("reports no run when the worker has no setup, and starting as soon as a rerun is requested", async () => {
  const f = await fixture({ runner: async () => 0 });
  f.setup.start(true);
  await f.settled;
  const retry = f.setup.rerun(f.reports[0]!.startedAt);
  const first = await setupNotice([f.setup], [], false, true);
  await retry;
  expect(first?.text).toContain("about to start");
  expect(await setupDetails([], false)).toEqual({ state: "not_run" });
});

it("reports running at admission and the outcome at the end, as epoch milliseconds with no path, script or log", async () => {
  const f = await fixture({ runner: async () => 3 });
  f.setup.start(true);
  await f.settled;
  await vi.waitFor(() => expect(f.reports).toHaveLength(2));
  const [running, failed] = f.reports;
  expect(running).toEqual({ state: "running", startedAt: expect.any(Number) });
  expect(failed).toEqual({ state: "failed", startedAt: running!.startedAt, finishedAt: expect.any(Number), exitCode: 3 });
  for (const report of f.reports) expect(CloudV2SetupStatusSchema.parse(report)).toEqual(report);
  expect(JSON.stringify(f.reports)).not.toMatch(/workspace-setup|checkoutPath|true/);
  expect(await setupDetails([f.setup], false)).toEqual({ state: "failed", exitCode: 3 });
});

it("reports the status file after each hello, and a run a hard stop left running as interrupted", async () => {
  const f = await fixture();
  await f.setup.reportCurrent();
  expect(f.reports).toEqual([]); // Never ran: no file, no report.
  await mkdir(f.statusDirectory, { recursive: true });
  const stale = { workspaceId: config.workspace.id, state: "running", startedAt: "2026-11-10T10:00:00.000Z" };
  await writeFile(f.statusPath, JSON.stringify(stale));
  await f.setup.reportCurrent();
  expect(f.reports).toEqual([{ state: "interrupted", startedAt: Date.parse(stale.startedAt) }]);
  // The report never rewrites the admission record.
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toEqual(stale);
  await writeFile(f.statusPath, JSON.stringify({ ...stale, state: "failed", finishedAt: "2026-11-10T10:01:00.000Z", exitCode: null, reason: "timed_out",
    source: { path: "scripts/setup.sh", commit: "a".repeat(40), blob: "b".repeat(40) } }));
  await f.setup.reportCurrent();
  expect(f.reports.at(-1)).toEqual({ state: "failed", startedAt: Date.parse(stale.startedAt), finishedAt: Date.parse("2026-11-10T10:01:00.000Z"), reason: "timed_out" });
  await writeFile(f.statusPath, JSON.stringify({ ...stale, workspaceId: "another" }));
  await f.setup.reportCurrent();
  expect(f.reports).toHaveLength(2);
});

it("reports a live run from its file as running, never interrupted", async () => {
  let finish!: (code: number) => void;
  const f = await fixture({ runner: () => new Promise(resolve => { finish = resolve; }) });
  f.setup.start(true);
  await vi.waitFor(() => expect(f.reports).toHaveLength(1));
  await f.setup.reportCurrent();
  expect(f.reports.map(report => report.state)).toEqual(["running", "running"]);
  finish(0);
  await f.settled;
  await vi.waitFor(() => expect(f.reports.at(-1)?.state).toBe("succeeded"));
});

it("never lets a failing report change the setup, and stops retrying on a refusal", async () => {
  const report = vi.fn(async () => { throw Object.assign(new Error("not found"), { status: 404 }); });
  const f = await fixture({ runner: async () => 0, report });
  f.setup.start(true);
  await f.settled;
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toMatchObject({ state: "succeeded", exitCode: 0 });
});

it("answers the Setup tab with the saved, redacted log and the outcome", async () => {
  const f = await fixture({ script: "pnpm install", runner: async (_file, _args, { output }) => {
    output(Buffer.from("Progress: 1\nERR_PNPM_FETCH_401\n"));
    return 1;
  } });
  expect(await f.setup.info()).toEqual({ hasCommand: true, command: "pnpm install", state: null, log: "", truncated: false });
  f.setup.start(true);
  await f.settled;
  const info = await f.setup.info();
  expect(info).toMatchObject({ hasCommand: true, command: "pnpm install", state: "failed", truncated: false });
  // CRLF for the tab's terminal, which does not convert line ends.
  expect(info.log).toContain("Progress: 1\r\nERR_PNPM_FETCH_401\r\n");
  expect(info.log).not.toMatch(/[^\r]\n/);
  expect(await f.setup.info({ statusOnly: true })).toMatchObject({ state: "failed", log: "" });
  // A run a hard stop left running has no result.
  await writeFile(f.statusPath, JSON.stringify({ workspaceId: config.workspace.id, state: "running", startedAt: "2026-11-10T10:00:00.000Z" }));
  expect((await f.setup.info()).state).toBe("stopped");
});

it("reports an interrupted setup and a fresh manual run separately, and stays quiet for a no-op", async () => {
  const f = await fixture({ runner: async () => 0 });
  await mkdir(f.statusDirectory);
  await writeFile(f.statusPath, JSON.stringify({ workspaceId: config.workspace.id, state: "running", startedAt: new Date(1000).toISOString() }));
  expect(await f.setup.agentStatus()).toMatchObject({ state: "interrupted", startedAt: 1000 });
  const interrupted = await setupNotice([f.setup], [], false);
  expect(interrupted?.text).toContain("interrupted");
  expect(await setupNotice([f.setup], interrupted!.keys, false)).toBeUndefined();
  const next = await f.setup.rerun(1000);
  await f.setup.done();
  expect(await f.setup.agentStatus()).toMatchObject({ state: "succeeded", startedAt: next.startedAt });
  expect((await setupNotice([f.setup], interrupted!.keys, false))?.text).toBe("");
  const empty = await fixture({ script: "" });
  empty.setup.start(true);
  await empty.setup.done();
  expect(await empty.setup.agentStatus()).toBeUndefined();
  expect(await setupNotice([empty.setup], [], false, true)).toBeUndefined();
});

it("names the repository still running and shares the setup output limit without losing attribution", async () => {
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const a = await fixture({ repository: "demo/first", runner: async (_, __, { output }) => {
    output(Buffer.from("start\nready\n")); return 0;
  } });
  const b = await fixture({ repository: "demo/second", runner: async (_, __, { output }) => {
    output(Buffer.from("loading\nbuilding\n")); await held; return 0;
  } });
  const both = [a.setup, b.setup];
  a.setup.start(true);
  await a.settled;
  b.setup.start(true);
  try {
    await vi.waitFor(async () => expect((await setupOutput(both, 4, true))?.lines)
      .toEqual(["[demo/first]", "ready", "[demo/second]", "building"]));
    const first = await setupNotice(both, [], true);
    expect(first?.text).toMatch(/^Setup for demo\/second is still running/);
    expect(first?.text).not.toContain("first");
    expect(await setupNotice(both, first!.keys, true)).toBeUndefined();
    expect(await setupOutput(both, 1, true)).toEqual({ lines: ["[demo/second] building"], truncated: true });
    finish();
    await b.settled;
    expect((await setupNotice(both, first!.keys, true))?.text).toBe("Setup for demo/second finished.");
    const late = await setupNotice(both, [], true);
    expect(late?.text).toBe("");
    expect(late?.keys).toHaveLength(2);
    expect(await setupNotice(both, late!.keys, true)).toBeUndefined();
  } finally { finish(); }
});

it("names waiting checkouts once on first dispatch, preserving subsequent phase notices", async () => {
  let release!: (code: number) => void;
  const pending = new Promise<number>(resolve => { release = resolve; });
  const api = await fixture({ repository: "org/api", runner: async () => pending, script: "make api" });
  const web = await fixture({ repository: "org/web", script: "make web" });
  const both = [api.setup, web.setup];
  web.setup.planStart(true);
  api.setup.start(true);
  try {
    await vi.waitFor(() => expect(api.reports).toHaveLength(1));
    expect(await setupDetails(both, true)).toEqual({ repositories: [
      { repository: "org/api", state: "running" }, { repository: "org/web", state: "starting" },
    ] });
    const first = await setupNotice(both, [], true, true);
    expect(first?.text).toMatch(/org\/api.*still running.*org\/web.*about to start/);
    expect(first?.text.match(/still running/g)).toHaveLength(1);
    expect(await setupNotice(both, first!.keys, true, false)).toBeUndefined();
    // One checkout finishes while another's status is still being read.
    vi.spyOn(web.setup, "agentStatus").mockImplementation(async () => {
      release(0);
      await api.settled;
      return undefined;
    });
    const [details, atDispatch] = await Promise.all([setupDetails(both, true), setupNotice(both, [], true, true)]);
    expect(details).toMatchObject({ repositories: [{ state: "passed" }, { state: "starting" }] });
    expect(atDispatch?.text).not.toContain("org/api");
    expect((await setupNotice(both, first!.keys, true, false))?.text).toBe("Setup for org/api finished.");
    const next = await setupNotice(both, [], true, true);
    expect(next?.text).not.toContain("org/api");
    expect(next?.text).toContain("org/web");
  } finally {
    release(0);
  }
});

it.each([0, 7])("does not repeat the wait when a queued repository starts, then reports its exit once (%i)", async code => {
  let finish!: (code: number) => void;
  const held = new Promise<number>(resolve => { finish = resolve; });
  const f = await fixture({ runner: async () => held });
  f.setup.planStart(true);
  const first = await setupNotice([f.setup], [], false, true);
  expect(first?.text).toContain("about to start");
  f.setup.start(true);
  try {
    await vi.waitFor(() => expect(f.reports).toHaveLength(1));
    const running = await setupNotice([f.setup], first!.keys, false);
    expect(running?.text ?? "").toBe("");
    finish(code);
    await f.settled;
    const ended = await setupNotice([f.setup], running?.keys ?? first!.keys, false);
    expect(ended?.text).toContain(code ? "failed" : "finished");
    expect(await setupNotice([f.setup], ended!.keys, false)).toBeUndefined();
  } finally { finish(code); }
});

it("re-evaluates the first message after taking it back even with the same saved keys", async () => {
  const f = await fixture();
  f.setup.planStart(true);
  const first = await setupNotice([f.setup], [], false, true);
  expect((await setupNotice([f.setup], first!.keys, false, true))?.text).toContain("about to start");
});
