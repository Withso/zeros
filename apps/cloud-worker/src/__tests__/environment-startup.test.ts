import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { HybridTransport } from "../hybrid-transport";
import { InboundBridge } from "../inbound-bridge";
import { RuntimeQuiescence } from "../runtime-quiescence";
import { CLIENT_A, FakeRelay, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import type { CloudV2ControlFrame, EnvironmentReloadReply } from "@zeros/protocol/cloud-v2-relay";
import type { SetupRunner } from "../workspace/setup";
import * as environmentSeed from "../workspace/environment-seed";

afterEach(() => vi.restoreAllMocks());
const versionId = "44444444-4444-4444-8444-444444444444";
const nextVersion = "55555555-5555-4555-8555-555555555555";
const cleared = "66666666-6666-4666-8666-666666666666";
async function fixture(mode: "held" | "lost" | "refused" | "ready", selectedScript = false, reload?: "startup" | "live", reloadFailures: number[] = []) {
  const f = await repositoryFixture();
  await writeFile(join(f.root, ".gitignore"), ".env*\n");
  if (selectedScript) {
    await writeFile(join(f.root, "setup.sh"), "printf setup\n");
    await f.git("add", "setup.sh"); await f.git("commit", "-m", "selected setup fixture");
  }
  if (mode === "refused") await writeFile(join(f.root, ".env.local"), "existing-user-file");
  const tokenFile = join(f.directory, "token"); await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  let receive!: (frame: CloudV2ControlFrame) => Promise<void>, release!: () => void, reports = 0;
  const hold = new Promise<void>(done => { release = done; }), ready: string[] = [], requests: Array<{ path: string; body: any }> = [];
  const failedPolls: number[] = [];
  const start = InboundBridge.prototype.start;
  vi.spyOn(InboundBridge.prototype, "start").mockImplementationOnce(async function (this: InboundBridge, handler) {
    receive = handler; return start.call(this, handler);
  });
  const keys = generateKeyPairSync("ed25519"), runner = vi.fn<SetupRunner>(async (_program, _args, input) => {
    observed.push(input.env.APP_SECRET === "synthetic-updated-value");
    return 0;
  }), observed: boolean[] = [], log: string[] = [];
  const saved = { repository: f.scope.workspace.repository, updateId: nextVersion,
    environment: { versionId: nextVersion, repositoryId: "123", variables: { APP_SECRET: "synthetic-updated-value" },
      files: [{ path: ".env.local", content: "VALUE=synthetic-updated-file\n" }] } };
  let update: EnvironmentReloadReply["updates"][number] | undefined = reload === "startup" ? saved : undefined;
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: f.scope.workspace.id, runtimeSha256: "a".repeat(64),
    tokenFile, port: 0, publicKeys: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()], retryBaseMs: 10, retryMaxMs: 10,
    onStatus: status => ready.push(status), fetch: async (url, options) => {
      const path = new URL(String(url)).pathname.split("/").at(-1)!, body = options?.body ? JSON.parse(String(options.body)) : null;
      requests.push({ path, body });
      if (path === "hello" || path === "config") return Response.json({ config: { ...config, agents: {}, workspace: { ...f.scope.workspace, setup: "synthetic setup", ...(selectedScript ? { setupScript: "setup.sh" } : {}) },
        environment: { versionId, repositoryId: "123", variables: { APP_SECRET: "synthetic-app-value" }, files: [{ path: ".env.local", content: "VALUE=synthetic-file-value\n" }] },
        ...(reload ? { environmentReload: 1 } : {}) } });
      if (path === "environment-reload") {
        if (body.waitMs && !update) await hold;
        if (body.waitMs && reloadFailures.length) {
          failedPolls.push(Date.now());
          return new Response(null, { status: reloadFailures.shift() });
        }
        if (update && !body.known.includes(update.updateId)) return Response.json({ updates: [update] });
        if (body.waitMs) await hold;
        return Response.json({ updates: [] });
      }
      if (path === "environment") {
        reports++;
        if (mode === "held") await Promise.race([hold, new Promise((_, reject) => {
          const abort = () => reject(new Error("Aborted environment report"));
          if (options?.signal?.aborted) abort(); else options?.signal?.addEventListener("abort", abort, { once: true });
        })]);
        if (mode === "lost" && reports === 1) throw new Error("Lost committed acknowledgement");
        return Response.json({ sequence: body.sequence });
      }
      if (path === "activity") return Response.json({ state: "running", loginRevision: "0" });
      if (path === "history") return Response.json({ sequence: body.sequence });
      return new Response(null, { status: 404 });
    } });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport, drivers: {}, workspaceServices: { watch: false },
    setupRunner: runner, log: line => log.push(line), prepareCheckout: async () => ({ createdBranch: true }) });
  worker.start();
  try { await expect.poll(() => reports, { timeout: 8000 }).toBeGreaterThan(0); }
  catch (error) { release(); await worker.dispose(); throw error; }
  return { ...f, worker, transport, runner, observed, log, ready, requests, failedPolls, release,
    save: (selection: "ordinary" | "clear" | "unknown" = "ordinary") => {
      update = selection === "clear" ? { repository: saved.repository, updateId: cleared }
        : { ...saved, repository: selection === "unknown" ? "fixture/unavailable" : saved.repository };
      release();
    },
    control: (frame: CloudV2ControlFrame) => receive(frame) };
}

it("does not request environment reloads without the configuration capability", async () => {
  const f = await repositoryFixture();
  const environmentUpdates = vi.fn(async () => []);
  const relay = Object.assign(new FakeRelay(), { environmentUpdates });
  const worker = new CloudWorker({ directory: f.state, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false } });
  try {
    worker.start();
    await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath: f.root } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    expect(relay.bridge("ENGINE_READY")).toHaveLength(1);
    expect(environmentUpdates).not.toHaveBeenCalled();
  } finally { await worker.dispose(); }
});

it("loads the latest pin before starting setup and rewrites an unchanged managed file", async () => {
  const f = await fixture("lost", true, "startup");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([true]);
    expect((await readFile(join(f.root, ".env.local"), "utf8")) === "VALUE=synthetic-updated-file\n").toBe(true);
  } finally { f.release(); await f.worker.dispose(); }
});

it("keeps a user-edited managed file on a running worker and records a note", async () => {
  const f = await fixture("ready", false, "live");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    await writeFile(join(f.root, ".env.local"), "VALUE=synthetic-user-file\n");
    f.save();
    await expect.poll(() => f.log.some(line => line.includes("Kept 1 existing, changed or unseeded environment file")), { timeout: 8000 }).toBe(true);
    expect((await readFile(join(f.root, ".env.local"), "utf8")) === "VALUE=synthetic-user-file\n").toBe(true);
  } finally { f.release(); await f.worker.dispose(); }
});

it("retries managed files when another Git operation temporarily holds the index", async () => {
  const admit = vi.spyOn(RuntimeQuiescence.prototype, "admit");
  const f = await fixture("ready", false, "live");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    const lock = join(f.root, ".git/index.lock");
    await writeFile(lock, "synthetic-lock");
    f.save();
    await expect.poll(() => f.log.includes("[environment] An environment file refresh is delayed. Retrying."), { timeout: 8000 }).toBe(true);
    const admissions = admit.mock.calls.length;
    const pendingPolls = () => f.requests.filter(row => row.path === "environment-reload" && row.body.waitMs > 0).length;
    await expect.poll(pendingPolls, { timeout: 8000 }).toBeGreaterThanOrEqual(3);
    expect(admit).toHaveBeenCalledTimes(admissions);
    await unlink(lock);
    await expect.poll(async () => (await readFile(join(f.root, ".env.local"), "utf8")) === "VALUE=synthetic-updated-file\n",
      { timeout: 8000 }).toBe(true);
  } finally { f.release(); await f.worker.dispose(); }
}, 20_000);

it("backs off exponentially across reload responses 404, 409 and 429", async () => {
  const f = await fixture("ready", false, "live", [404, 409, 429]);
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    f.save();
    await expect.poll(() => f.requests.some(row => row.path === "environment-reload" && row.body.known.includes(nextVersion)),
      { timeout: 18_000 }).toBe(true);
    expect(f.failedPolls).toHaveLength(3);
    expect(f.failedPolls[1]! - f.failedPolls[0]!).toBeGreaterThanOrEqual(990);
    expect(f.failedPolls[2]! - f.failedPolls[1]!).toBeGreaterThanOrEqual(1990);
  } finally { f.release(); await f.worker.dispose(); }
}, 30_000);

it("acknowledges a skipped repository on the next long poll", async () => {
  const f = await fixture("ready", false, "live");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    const polls = () => f.requests.filter(row => row.path === "environment-reload" && row.body.waitMs > 0);
    await expect.poll(() => polls().length, { timeout: 8000 }).toBe(1);
    f.save("unknown");
    await expect.poll(() => polls()[1]?.body.known, { timeout: 8000 }).toEqual([nextVersion]);
  } finally { f.release(); await f.worker.dispose(); }
});

it("picks up a clear saved while the first refresh is still settling", async () => {
  let enter!: () => void, finish!: () => void;
  const writing = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const actual = environmentSeed.reloadSeededEnvironment;
  vi.spyOn(environmentSeed, "reloadSeededEnvironment").mockImplementationOnce(async (...args) => {
    const result = await actual(...args);
    enter();
    await hold;
    return result;
  });
  const f = await fixture("ready", false, "live");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    f.save();
    await writing;
    f.save("clear");
    finish();
    await expect.poll(() => f.requests.some(row => row.path === "environment-reload" && row.body.known.includes(cleared)),
      { timeout: 8000 }).toBe(true);
    await expect(readFile(join(f.root, ".env.local"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { finish(); f.release(); await f.worker.dispose(); }
}, 20_000);

it("keeps Stop pending until an admitted environment file mutation settles", async () => {
  const actual = environmentSeed.reloadSeededEnvironment;
  let finish!: () => void, entered!: () => void, stopping!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const stopEntered = new Promise<void>(resolve => { stopping = resolve; });
  vi.spyOn(environmentSeed, "reloadSeededEnvironment").mockImplementationOnce(async (...args) => {
    args[3].addEventListener("abort", stopping, { once: true });
    const result = await actual(...args);
    entered();
    await held;
    return result;
  });
  const f = await fixture("ready", false, "live");
  try {
    await expect.poll(() => f.observed, { timeout: 8000 }).toEqual([false]);
    f.save();
    await writing;
    let closed = false;
    const closing = f.control({ t: "stop", id: randomUUID() }).then(() => { closed = true; });
    try {
      await stopEntered;
      await setImmediate();
      expect(closed).toBe(false);
    }
    finally { finish(); await closing; }
  } finally { finish(); f.release(); await f.worker.dispose(); }
}, 20_000);

it.each([false, true])("retries the exact durable seed proof before config or setup (selected script=%s)", async selected => {
  const f = await fixture("lost", selected);
  try {
    await expect.poll(() => f.runner.mock.calls.length, { timeout: 8000 }).toBe(1);
    const reports = f.requests.filter(row => row.path === "environment");
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports.every(row => JSON.stringify(row.body) === JSON.stringify(reports[0]!.body))).toBe(true);
    expect(f.requests.filter(row => row.path !== "timing").slice(0, 4).map(row => row.path)).toEqual(["hello", "environment", "environment", "config"]);
    expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("VALUE=synthetic-file-value\n");
    expect(f.ready).toContain("connected");
  } finally { f.release(); await f.worker.dispose(); }
}, 20_000);

it.each(["stop", "dispose"] as const)("%s cancels a held seed acknowledgement before selected-script admission", async mode => {
  const f = await fixture("held", true); let settled = false;
  try {
    expect(f.runner).not.toHaveBeenCalled(); expect(f.ready).not.toContain("connected");
    const closing = mode === "stop" ? f.control({ t: "stop", id: randomUUID() }) : f.worker.dispose();
    void closing.then(() => { settled = true; });
    await expect.poll(() => settled, { timeout: 1000 }).toBe(true);
    expect(f.runner).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(join(f.state, "environment-seed/manifest.json"), "utf8")).complete).toBe(true);
  } finally { f.release(); await f.worker.dispose(); }
});

it("a refused seed reports only its closed code and never starts services or setup", async () => {
  const f = await fixture("refused");
  try {
    await expect.poll(() => f.ready.includes("stopped")).toBe(true);
    expect(f.requests.find(row => row.path === "environment")?.body).toEqual({ versionId, sequence: 1, state: "failed", errorCode: "cloud_environment_path_conflict" });
    expect(f.requests.filter(row => row.path === "config")).toHaveLength(0);
    expect(f.runner).not.toHaveBeenCalled();
    expect(await readFile(join(f.root, ".env.local"), "utf8")).toBe("existing-user-file");
  } finally { f.release(); await f.worker.dispose(); }
});
