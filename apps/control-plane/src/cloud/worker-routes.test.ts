import { readdirSync, readFileSync } from "node:fs";
import { z } from "zod";
import { requiredWakeFeatures } from "./installed-runtime.js";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { CLOUD_V2_HISTORY_GZIP_MAX_RATIO, CLOUD_V2_MAX_FRAME_BYTES } from "./contract.js";
import { createCloudV2WorkerRoutes, type CloudV2WorkerRouteDeps } from "./worker-routes.js";
import { newCloudV2Token } from "./tokens.js";
import type { CloudV2Store, CloudV2Workspace } from "./store.js";
import { CloudV2ControlFrameSchema as legacyWorkerFrame } from "./__fixtures__/worker-contract-before-identity.js";
import { CloudV2PromptSchema, type CloudV2PromptPullReply } from "./prompt-contract.js";
import { CloudRecoveryReplySchema } from "./recovery-quiesce-contract.js";
import { CloudV2PromptSignals } from "./prompt-signals.js";

function fixture(prompts = false, tickets?: Parameters<typeof createCloudV2WorkerRoutes>[1],
  smallBackup?: CloudV2WorkerRouteDeps["smallBackup"]) {
  const bootId = randomUUID(), token = newCloudV2Token("worker").token;
  const w = { id: randomUUID(), organizationId: randomUUID(), creatorUserId: randomUUID(), repository: "o/r", branch: "w", baseBranch: "main", state: "running", accessEpoch: "0", loginRevision: "0" } as CloudV2Workspace & { accessEpoch: string; loginRevision: string };
  let allowed = true, revision = "0";
  let notify!: () => void;
  const notified = new Promise<void>(resolve => { notify = resolve; });
  const cancelWait = vi.fn();
  const pull = vi.fn(async (): Promise<CloudV2PromptPullReply> => ({ prompts: [], stops: [] }));
  const outcome = vi.fn(async () => ({ state: "failed" as const }));
  const deps: CloudV2WorkerRouteDeps = {
    ...(smallBackup && { smallBackup }),
    runtimeSha256: "a".repeat(64),
    promptOutbox: prompts,
    waitForPrompts: vi.fn(() => ({ wait: notified, dispose: cancelWait })),
    store: {
      prompts: { pull, outcome } as unknown as CloudV2Store["prompts"],
      beginWorkerHello: vi.fn(async value => allowed && value === token ? w : null),
      workerHelloIdentity: vi.fn(async value => allowed && value === token ? w : null),
      acceptWorkerHello: vi.fn(async value => allowed && value === token ? w : null),
      workerSession: vi.fn(async (value, boot) => allowed && value === token && boot === bootId ? { ...w, loginRevision: revision } : null),
      accessEpoch: vi.fn(async () => allowed ? "0" : null),
      loginRevision: vi.fn(async () => revision),
      markActive: vi.fn(async () => {}),
      writeWorkerHistory: vi.fn(async () => {}),
      failWorkerCheckout: vi.fn(async () => true),
    },
    config: vi.fn(async () => ({ t: "config", loginRevision: revision,
      workspace: { id: w.id, organizationId: w.organizationId, repository: w.repository, branch: w.branch, baseBranch: w.baseBranch, checkoutPath: "/home/user/o/r" }, agents: {} })),
    githubToken: vi.fn(async () => ({ token: "synthetic-github-token", expiresAt: 5000 })),
  };
  const app = new Hono();
  app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
  app.route("/", createCloudV2WorkerRoutes(deps, tickets));
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => app.request(`/v2/cloud/worker/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "x-zeros-worker-boot": bootId, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  /** A raw body with the worker's Content-Length, as fetch sends it. */
  const post = (path: string, payload: Uint8Array, headers: Record<string, string> = {}) => app.request(`/v2/cloud/worker/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "x-zeros-worker-boot": bootId, "content-type": "application/json",
      "content-length": String(payload.byteLength), ...headers }, body: payload });
  return { w, bootId, token, deps, request, post, notify, cancelWait, pull, outcome,
    revoke: () => { allowed = false; }, revise: (value: string) => { revision = value; } };
}
it("accepts only a live delivery reference for first words, with the server's arrival time", async () => {
  const f = fixture(), firstWords = vi.fn(), deliveryId = randomUUID();
  Object.assign(f.deps, { starts: { firstWords } });
  const ready = await f.deps.store.workerSession(f.token, f.bootId);
  vi.mocked(f.deps.store.acceptWorkerHello).mockResolvedValue({ ...ready!, startRequestedAt: 1000 });
  const hello = await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) });
  expect(await hello.json()).toMatchObject({ firstWordsUntil: 61_000 });
  expect((await f.request("first-words", { deliveryId, text: "private" })).status).toBe(400);
  expect((await f.request("first-words", { deliveryId })).status).toBe(200);
  f.revoke();
  expect((await f.request("first-words", { deliveryId })).status).toBe(401);
  expect(firstWords).toHaveBeenCalledExactlyOnceWith(ready!.id, f.bootId, deliveryId, expect.any(Number));
});

it("accepts outbound hello and returns configuration, refusing stale runtimes", async () => {
  const f = fixture();
  const body = { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) };
  const response = await f.request("hello", body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ config: { t: "config", loginRevision: "0" } });
  expect((await f.request("hello", { ...body, runtimeSha256: "b".repeat(64) })).status).toBe(409);
});
it("delivers a recovery hint only to the advertising worker and withholds prompts while fenced", async () => {
  const f = fixture(true), id = randomUUID();
  const auth = await f.deps.store.workerSession(f.token, f.bootId);
  vi.mocked(f.deps.store.workerSession).mockResolvedValue({ ...auth!, ...{ recoveryAttemptId: id } });
  const recovery = { pull: vi.fn(async () => ({ hold: true, hint: { id } })), request: vi.fn(), hello: vi.fn(), setup: vi.fn() };
  Object.assign(f.deps, { recovery });
  const legacy = await f.request("prompts/pull", { waitMs: 0 });
  expect(await legacy.json()).toEqual({ prompts: [], stops: [] });
  const capable = await f.request("prompts/pull", { waitMs: 25_000 }, { "x-zeros-worker-features": "recovery-quiesce-v1" });
  expect(await capable.json()).toEqual({ prompts: [], stops: [], recovery: { id } });
  expect(f.pull).not.toHaveBeenCalled();
  expect(f.cancelWait).toHaveBeenCalledOnce();
});
it("rechecks a recovery fence that arrived during a delivery long poll", async () => {
  const f = fixture(true), id = randomUUID();
  const auth = await f.deps.store.workerSession(f.token, f.bootId);
  const recovery = { pull: vi.fn(async () => ({ hold: true, hint: { id } })), request: vi.fn(), hello: vi.fn(), setup: vi.fn() };
  Object.assign(f.deps, { recovery });
  const pending = f.request("prompts/pull", { waitMs: 25_000 }, { "x-zeros-worker-features": "recovery-quiesce-v1" });
  await vi.waitFor(() => expect(f.pull).toHaveBeenCalledOnce());
  vi.mocked(f.deps.store.workerSession).mockResolvedValue({ ...auth!, ...{ recoveryAttemptId: id } });
  f.notify();
  expect(await (await pending).json()).toEqual({ prompts: [], stops: [], recovery: { id } });
  expect(f.pull).toHaveBeenCalledOnce();
});
it("authenticates and binds recovery seals and status replies before exposing the closed protocol", async () => {
  const f = fixture(), id = randomUUID(), generation = 8;
  const request = vi.fn(async () => ({ id, generation, status: "sealed" as const }));
  Object.assign(f.deps, { recovery: { pull: vi.fn(), request, hello: vi.fn(), setup: vi.fn() } });
  const headers = { "x-zeros-worker-features": "recovery-quiesce-v1" };
  expect((await f.request("recovery", { op: "seal", id, generation })).status).toBe(404);
  for (const op of ["seal", "status"]) {
    const reply = await f.request("recovery", { op, id, generation }, headers);
    expect(reply.status).toBe(200);
    expect(CloudRecoveryReplySchema.parse(await reply.json())).toEqual({ id, generation, status: "sealed" });
  }
  expect(request).toHaveBeenCalledWith(f.token, f.bootId, { op: "status", id, generation });
  expect((await f.request("recovery", { op: "seal", id, generation: -1 }, headers)).status).toBe(400);
  f.revoke();
  expect((await f.request("recovery", { op: "status", id, generation }, headers)).status).toBe(401);
  expect(request).toHaveBeenCalledTimes(2);
});
it("negotiates push signals on hello and config without changing older worker configuration", async () => {
  const f = fixture(true), config = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...config, pushSignals: 1 });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const old = (await (await f.request(path, input, { "x-zeros-worker-features": "prompt-outbox-v1" })).json()).config;
    expect(old).not.toHaveProperty("pushSignals");
    expect(legacyWorkerFrame.safeParse(old).success).toBe(true);
    const capable = (await (await f.request(path, input, { "x-zeros-worker-features": "prompt-outbox-v1,push-signals-v1" })).json()).config;
    expect(capable.pushSignals).toBe(1);
  }
});
it.each(["", "boot-timings-v10", "boot-timings-v1"])("negotiates boot timing marks on hello and refreshed config: %s", async feature => {
  const f = fixture(), config = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...config, bootTimings: 1 });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const reply = await f.request(path, input, { "x-zeros-worker-features": feature });
    expect(reply.status).toBe(200);
    const body = await reply.json();
    expect(body.config.bootTimings).toBe(feature === "boot-timings-v1" ? 1 : undefined);
    if (!feature) expect(legacyWorkerFrame.safeParse(body.config).success).toBe(true);
  }
});
it("accepts only numeric wake measurements from the current boot, once the switch is on", async () => {
  const f = fixture();
  const sample = { loadedMs: 101, majorPageFaults: 0, cpuSomeUs: 4355, systemdToNodeMs: 11 };
  expect((await f.request("wake-sample", sample)).status).toBe(200);
  f.deps.wakeSamples = { workerLoaded: vi.fn() };
  for (const invalid of [{ extra: 10 }, { cpuFullUs: "private" }, { systemdToNodeMs: -1 }, { ioSomeUs: 1e20 }])
    expect((await f.request("wake-sample", { ...sample, ...invalid })).status).toBe(400);
  expect((await f.request("wake-sample", sample)).status).toBe(200);
  expect(f.deps.wakeSamples.workerLoaded).toHaveBeenCalledWith(expect.any(String), f.bootId, sample);
  f.revoke();
  expect((await f.request("wake-sample", sample)).status).toBe(401);
  expect(f.deps.wakeSamples.workerLoaded).toHaveBeenCalledTimes(1);
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
});

it("records authorized boot timing marks without changing activity or accepting a foreign boot", async () => {
  const f = fixture(); f.deps.timing = vi.fn();
  const headers = { "x-zeros-worker-features": "boot-timings-v1" };
  const mark = { phase: "worker_listening", uptimeMs: 120, atMs: 1_800_000_000_120, bootId: f.bootId, helloSequence: 1 };
  expect((await f.request("timing", mark, headers)).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledWith(expect.objectContaining(mark));
  expect((await f.request("timing", mark, headers)).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledTimes(1);
  expect((await f.request("timing", { ...mark, bootId: randomUUID() }, headers)).status).toBe(401);
  expect((await f.request("timing", { ...mark, phase: "worker_first_inbound", firstStatus: 401, refusedBefore: 2 }, headers)).status).toBe(200);
  for (const input of [{ ...mark, token: "synthetic-secret" }, { ...mark, firstStatus: 101 },
    { ...mark, phase: "worker_first_inbound", firstStatus: 502, refusedBefore: 0 }])
    expect((await f.request("timing", input, headers)).status).toBe(400);
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
  f.revoke();
  expect((await f.request("timing", mark, headers)).status).toBe(401);
});
it("admits a bounded startup timing batch once and never lets diagnostics change readiness", async () => {
  const f = fixture(); f.deps.timing = vi.fn();
  const headers = { "x-zeros-worker-features": "boot-timings-v1" };
  const mark = { phase: "worker_applied_ready", uptimeMs: 400, atMs: 1_800_000_000_400, bootId: f.bootId, helloSequence: 1 };
  const records = [{ phase: "worker_services", durationMs: 23 }, mark, mark];
  expect((await f.request("timing", { records }, headers)).status).toBe(200);
  expect(f.deps.store.workerSession).toHaveBeenCalledExactlyOnceWith(f.token, f.bootId);
  expect(f.deps.timing).toHaveBeenCalledTimes(2);
  expect(f.deps.timing).toHaveBeenLastCalledWith(expect.objectContaining(mark));
  expect(f.deps.store.acceptWorkerHello).not.toHaveBeenCalled();
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
  f.deps.timing = () => { throw new Error("diagnostics unavailable"); };
  expect((await f.request("timing", { records: [{ ...mark, phase: "worker_hello_acked" }] }, headers)).status).toBe(200);
});
it("rejects the whole timing batch before emitting any record from a foreign boot or invalid envelope", async () => {
  const f = fixture(); f.deps.timing = vi.fn();
  const headers = { "x-zeros-worker-features": "boot-timings-v1" };
  const duration = { phase: "worker_services", durationMs: 23 };
  const mark = { phase: "worker_applied_ready", uptimeMs: 400, atMs: 1_800_000_000_400, bootId: randomUUID(), helloSequence: 1 };
  expect((await f.request("timing", { records: [duration, mark] }, headers)).status).toBe(401);
  expect((await f.request("timing", { records: [duration] })).status).toBe(401);
  for (const input of [{ records: [] }, { records: Array.from({ length: 33 }, () => duration) },
    { records: [duration, { ...duration, token: "synthetic-secret" }] }, { records: [duration], extra: 1 }]) {
    expect((await f.request("timing", input, headers)).status).toBe(400);
  }
  expect(f.deps.timing).not.toHaveBeenCalled();
  expect((await f.request("timing", { records: Array.from({ length: 32 }, () => duration) }, headers)).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledTimes(1);
  f.revoke();
  expect((await f.request("timing", { records: [duration] }, headers)).status).toBe(401);
});
it("accepts a minute-long pull only for the authenticated push-signals worker and rechecks after waiting", async () => {
  const f = fixture(true);
  const unsupported = await f.request("prompts/pull", { waitMs: 60_000 });
  expect(unsupported.status).toBe(400);
  expect(f.deps.waitForPrompts).not.toHaveBeenCalled();
  let registered!: () => void;
  const waiting = new Promise<void>(resolve => { registered = resolve; });
  const original = vi.mocked(f.deps.waitForPrompts!).getMockImplementation()!;
  vi.mocked(f.deps.waitForPrompts!).mockImplementation((...args) => { registered(); return original(...args); });
  const request = f.request("prompts/pull", { waitMs: 60_000 }, { "x-zeros-worker-features": "push-signals-v1" });
  await Promise.race([waiting, request.then(response => { throw new Error(`Long poll refused before waiting: ${response.status}`); })]);
  expect(f.deps.waitForPrompts).toHaveBeenCalledWith(expect.any(String), 60_000, expect.any(AbortSignal), { id: f.bootId, requestOrder: expect.any(Number) });
  f.revoke(); f.notify();
  expect((await request).status).toBe(401);
  expect(f.cancelWait).toHaveBeenCalledOnce();
});
it("releases the previous boot's minute-long pull when the new boot starts polling", async () => {
  const f = fixture(true), nextBoot = randomUUID();
  const workspace = (await f.deps.store.workerSession(f.token, f.bootId))!;
  let currentBoot = f.bootId;
  vi.mocked(f.deps.store.workerSession).mockImplementation(async (token, boot) => token === f.token && boot === currentBoot ? workspace : null);
  const signals = new CloudV2PromptSignals({ singleLongPollPerKey: true });
  vi.mocked(f.deps.waitForPrompts!).mockImplementation((...args) => signals.wait(...args));
  const poll = (boot: string) => f.request("prompts/pull", { waitMs: 60_000 }, {
    "x-zeros-worker-boot": boot, "x-zeros-worker-features": "push-signals-v1",
  });
  const first = poll(f.bootId);
  try {
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(1));
    currentBoot = nextBoot;
    const next = poll(nextBoot);
    await Promise.race([vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(2)),
      next.then(response => { throw new Error(`Replacement pull ended before waiting: ${response.status}`); })]);
    expect((await first).status).toBe(401);
    signals.wake(workspace.id);
    expect((await next).status).toBe(200);
  } finally { signals.wakeAll(); }
});

it("keeps the new boot's poll when an earlier authentication query returns late", async () => {
  const f = fixture(true), nextBoot = randomUUID();
  const workspace = (await f.deps.store.workerSession(f.token, f.bootId))!;
  let finishOldAuth!: (session: typeof workspace) => void;
  const oldAuth = new Promise<typeof workspace>(resolve => { finishOldAuth = resolve; });
  const workerSession = vi.mocked(f.deps.store.workerSession);
  workerSession.mockClear().mockImplementation(async (_token, boot) => boot === nextBoot ? workspace : oldAuth);
  const signals = new CloudV2PromptSignals({ singleLongPollPerKey: true });
  vi.mocked(f.deps.waitForPrompts!).mockImplementation((...args) => signals.wait(...args));
  const poll = (boot: string) => f.request("prompts/pull", { waitMs: 60_000 }, {
    "x-zeros-worker-boot": boot, "x-zeros-worker-features": "push-signals-v1",
  });
  const first = poll(f.bootId);
  try {
    await vi.waitFor(() => expect(workerSession).toHaveBeenCalledWith(f.token, f.bootId));
    const next = poll(nextBoot);
    await vi.waitFor(() => expect(f.pull).toHaveBeenCalledTimes(1));
    finishOldAuth(workspace);
    const ended = await Promise.race([first.then(reply => ({ boot: f.bootId, status: reply.status })),
      next.then(reply => ({ boot: nextBoot, status: reply.status }))]);
    expect(ended).toEqual({ boot: f.bootId, status: 429 });
    expect(f.pull).toHaveBeenCalledTimes(1);
    signals.wake(workspace.id);
    expect((await next).status).toBe(200);
  } finally { signals.wakeAll(); }
});
it("selects the authenticated workspace's runtime before mutating its boot or publishing config", async () => {
  const f = fixture(), candidate = "b".repeat(64);
  f.deps.runtimeSha256ForWorkspace = vi.fn(async () => candidate);
  const body = { bootId: f.bootId, protocol: 2, runtimeSha256: candidate };
  expect((await f.request("hello", { ...body, runtimeSha256: "a".repeat(64) })).status).toBe(409);
  expect(f.deps.store.beginWorkerHello).not.toHaveBeenCalled();
  expect(f.deps.config).not.toHaveBeenCalled();
  expect((await f.request("hello", body)).status).toBe(200);
  expect(f.deps.runtimeSha256ForWorkspace).toHaveBeenCalledWith(expect.objectContaining({ creatorUserId: expect.any(String) }));
});
it("does not fall back to the channel runtime when workspace runtime lookup fails", async () => {
  const f = fixture();
  f.deps.runtimeSha256ForWorkspace = vi.fn(async () => { throw new Error("synthetic-private-lookup-error"); });
  const response = await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) });
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("synthetic-private");
  expect(f.deps.store.beginWorkerHello).not.toHaveBeenCalled();
  expect(f.deps.store.acceptWorkerHello).not.toHaveBeenCalled();
});
it("carries a bounded rejected-token digest and purpose from the authenticated worker to the token source", async () => {
  const f = fixture(), failedTokenSha256 = "a".repeat(64);
  for (const purpose of ["git", "gh"] as const) {
    const response = await f.request("github-token", { purpose, failedTokenSha256 });
    expect(response.status).toBe(200);
    expect(f.deps.githubToken).toHaveBeenLastCalledWith(expect.objectContaining({ creatorUserId: expect.any(String) }), purpose, failedTokenSha256);
  }
  for (const hash of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "a".repeat(64) + "\n"])
    expect((await f.request("github-token", { failedTokenSha256: hash })).status).toBe(400);
});
it("negotiates user-token recovery for hello and refreshed configuration without breaking legacy workers", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, githubUserTokens: 1 });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const old = (await (await f.request(path, body)).json()).config;
    expect(old).not.toHaveProperty("githubUserTokens");
    expect(legacyWorkerFrame.safeParse(old).success).toBe(true);
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "github-user-token-v1" })).json()).config.githubUserTokens).toBe(1);
  }
});
it("delivers the trusted review identity only after exact feature negotiation on hello and refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const codeReview = { userId: randomUUID(), userName: "Fixture reviewer" };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, codeReview });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "mcp-v1", "code-review-v10"]) {
      const frame = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config;
      expect(frame).not.toHaveProperty("codeReview");
      expect(legacyWorkerFrame.safeParse(frame).success).toBe(true);
    }
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "mcp-v1, code-review-v1" })).json()).config.codeReview).toEqual(codeReview);
  }
});
it("refuses required environment pins on old workers instead of stripping or releasing values", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const environment = { versionId: randomUUID(), repositoryId: "42", variables: { APP_SECRET: "synthetic-environment-secret" }, files: [] };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, environment });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "workspace-environment-v10", "mcp-v1"]) {
      const response = await f.request(path, input, { "x-zeros-worker-features": features });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: { code: "cloud_environment_runtime_required" } });
    }
    expect((await (await f.request(path, input, { "x-zeros-worker-features": "mcp-v1, workspace-environment-v1" })).json()).config.environment).toEqual(environment);
  }
  expect(f.deps.store.acceptWorkerHello).toHaveBeenCalledTimes(1);
});
it("requires explicit Dev fixture Git support on hello and refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const devFixture = { url: "https://dev-api.zeros.build/p/zd-ghfix001/abc123abc123/v1/github/fixture/git",
    capability: "a".repeat(64) };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, devFixture } });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const old = await f.request(path, input, { "x-zeros-worker-features": "dev-fixture-git-v10" });
    expect(old.status).toBe(409);
    expect(await old.json()).toEqual({ error: { code: "worker_runtime_mismatch" } });
    const current = await f.request(path, input, { "x-zeros-worker-features": "dev-fixture-git-v1" });
    expect((await current.json()).config.workspace.devFixture).toEqual(devFixture);
  }
  expect(f.deps.store.acceptWorkerHello).toHaveBeenCalledTimes(1);
});
it("requires exact repository setup support before hello readiness or refreshed config", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, setupScript: "fixture-setup/install.sh", setup: "echo inline" } });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "workspace-setup-v1", "repository-setup-v10"]) {
      const response = await f.request(path, input, { "x-zeros-worker-features": features });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: { code: "cloud_repository_setup_runtime_required" } });
    }
    const response = await f.request(path, input, { "x-zeros-worker-features": "workspace-setup-v1, repository-setup-v1" });
    expect(response.status).toBe(200);
    expect((await response.json()).config.workspace).toMatchObject({ setupScript: "fixture-setup/install.sh", setup: "echo inline" });
  }
  expect(f.deps.store.acceptWorkerHello).toHaveBeenCalledTimes(1);
});
it("sends a build's setup with its commit only to a worker that compares them, and neither to a released one", async () => {
  const builtCommit = "b".repeat(40), f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const repository = { checkoutPath: original.workspace.checkoutPath, branch: "zeros/app", baseBranch: "main" };
  const repositories = [{ ...repository, repository: original.workspace.repository, setup: "make api", builtCommit },
    { ...repository, repository: "withso/web", checkoutPath: "/home/user/zeros-app/web", setup: "make web", setupScript: "bin/setup.sh", builtCommit },
    { ...repository, repository: "withso/new", checkoutPath: "/home/user/zeros-app/new", setup: "make new" }];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, setup: "make api", setupScript: "bin/setup.sh", builtCommit,
    root: "/home/user/zeros-app", repositories } });
  const folder = new URL("../client-contracts/released/", import.meta.url), released = readdirSync(folder).filter(name => name.startsWith("worker-"));
  expect(released.length).toBeGreaterThan(0);
  for (const name of released) {
    const { headers, entries } = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as { headers: Record<string, string>; entries: { id: string; response: never }[] };
    const own = z.fromJSONSchema(entries.find(entry => entry.id === "worker.hello")!.response);
    for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
      const older = await (await f.request(path, input, headers)).json();
      expect(own.safeParse(older).error, name).toBeUndefined();
      for (const entry of [older.config.workspace, ...older.config.workspace.repositories.slice(0, 2)])
        for (const field of ["setup", "setupScript", "builtCommit"]) expect(entry).not.toHaveProperty(field);
      expect(older.config.workspace.repositories[2].setup).toBe("make new");

      const current = await (await f.request(path, input, { "x-zeros-worker-features": `${headers["X-Zeros-Worker-Features"]},setup-newer-code-v1` })).json();
      expect(own.safeParse(current).success, name).toBe(false);
      expect(current.config.workspace).toMatchObject({ setup: "make api", setupScript: "bin/setup.sh", builtCommit });
      expect(current.config.workspace.repositories.map((entry: { builtCommit?: string }) => entry.builtCommit)).toEqual([builtCommit, builtCommit, undefined]);
    }
  }
});
it("keeps the names of renamed repositories from a released worker, whose contract refuses them", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const repositoryNames = [{ repositoryId: "43", names: ["withso/site", "withso/web"] }];
  const repository = { repository: original.workspace.repository, checkoutPath: original.workspace.checkoutPath, branch: "zeros/app", baseBranch: "main" };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, root: "/home/user/zeros-app", repositoryNames,
    repositories: [repository, { ...repository, repository: "withso/web", checkoutPath: "/home/user/zeros-app/web" }] } });
  const folder = new URL("../client-contracts/released/", import.meta.url), released = readdirSync(folder).filter(name => name.startsWith("worker-"));
  for (const name of released) {
    const { headers, entries } = JSON.parse(readFileSync(new URL(name, folder), "utf8")) as { headers: Record<string, string>; entries: { id: string; response: never }[] };
    const own = z.fromJSONSchema(entries.find(entry => entry.id === "worker.hello")!.response);
    for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
      const older = await (await f.request(path, input, headers)).json();
      expect(own.safeParse(older).error, name).toBeUndefined();
      expect(older.config.workspace).not.toHaveProperty("repositoryNames");
      const current = await (await f.request(path, input, { "x-zeros-worker-features": `${headers["X-Zeros-Worker-Features"]},repository-names-v1` })).json();
      expect(current.config.workspace.repositoryNames).toEqual(repositoryNames);
    }
  }
});
it("sends repository run actions only to a worker that layers them, on hello and refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const run_actions = [{ id: "dev", name: "Dev", command: "pnpm dev" }];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, behavior: { review: "model", run_actions } } });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const older = await f.request(path, input, { "x-zeros-worker-features": "repository-behavior-v1" });
    expect((await older.json()).config.workspace.behavior).toEqual({ review: "model" });
    const current = await f.request(path, input, { "x-zeros-worker-features": "repository-behavior-v1, repository-run-actions-v1" });
    expect((await current.json()).config.workspace.behavior).toEqual({ review: "model", run_actions });
  }
});
it("delivers a workspace of several repositories only to a worker that holds them all, each repository as it may parse it", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const repositories = [
    { repository: original.workspace.repository, checkoutPath: original.workspace.checkoutPath, branch: "zeros/app", baseBranch: "main", baseCommit: "a".repeat(40),
      github: { repositoryId: "42", repository: "withso/api", previousRepositories: ["withso/api"] } },
    { repository: "withso/web", checkoutPath: "/home/user/zeros-app/web", branch: "zeros/app", baseBranch: "next", baseCommit: "b".repeat(40), setup: "make",
      github: { repositoryId: "43", repository: "withso/web", previousRepositories: ["withso/web"] } }];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, root: "/home/user/zeros-app", repositories } });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const refused = await f.request(path, input, { "x-zeros-worker-features": "workspace-setup-v1, checkout-v2, github-pr-v1" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "cloud_repositories_runtime_required" } });
    const accepted = await f.request(path, input, { "x-zeros-worker-features": "workspace-repositories-v1, checkout-v2" });
    expect(accepted.status).toBe(200);
    // Each repository carries only what this worker said it parses, as the first's fields do.
    expect((await accepted.json()).config.workspace).toMatchObject({ root: "/home/user/zeros-app", repositories: [
      { repository: original.workspace.repository, checkoutPath: original.workspace.checkoutPath, baseCommit: "a".repeat(40) },
      { repository: "withso/web", checkoutPath: "/home/user/zeros-app/web", baseBranch: "next", baseCommit: "b".repeat(40) }] });
  }
  const delivered = await (await f.request("config", undefined, { "x-zeros-worker-features": "workspace-repositories-v1" })).json();
  for (const entry of delivered.config.workspace.repositories) for (const field of ["github", "setup", "baseCommit"]) expect(entry).not.toHaveProperty(field);
});
it("delivers a workspace's submodule plan only to a worker that fetches them; an older one opens the workspace without it", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const submodules = [{ position: 0, path: "lib", repository: "acme/lib", commit: "a".repeat(40), gitDir: `modules/${"b".repeat(64)}` }];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, submodules } });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const older = await f.request(path, input, { "x-zeros-worker-features": "checkout-v2" });
    expect(older.status).toBe(200);
    expect((await older.json()).config.workspace).not.toHaveProperty("submodules");
    const current = await f.request(path, input, { "x-zeros-worker-features": "checkout-v2, workspace-submodules-v1" });
    expect((await current.json()).config.workspace.submodules).toEqual(submodules);
  }
});
it("acknowledges bounded environment status only for the current authenticated boot", async () => {
  const f = fixture(), status = { versionId: randomUUID(), sequence: 1, state: "ready" };
  f.deps.environmentReport = vi.fn(async () => {});
  const response = await f.request("environment", status);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sequence: 1 });
  expect(f.deps.environmentReport).toHaveBeenCalledExactlyOnceWith(f.token, f.bootId, status);
  expect((await f.request("environment", { ...status, message: "synthetic-value-must-not-echo" })).status).toBe(400);
  expect((await f.request("environment", status, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  expect(f.deps.environmentReport).toHaveBeenCalledTimes(1);
});
it("reports checkout failure using only worker identity even during a GitHub outage", async () => {
  const f = fixture();
  f.deps.authorizeSource = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "Unavailable"); });
  expect((await f.request("checkout-failed", {})).status).toBe(200);
  expect(f.deps.store.failWorkerCheckout).toHaveBeenCalledExactlyOnceWith(f.token, f.bootId);
  expect(f.deps.authorizeSource).not.toHaveBeenCalled();
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
});
it("refuses a stale boot at the atomic failure write and rejects arbitrary error payloads", async () => {
  const f = fixture();
  expect((await f.request("checkout-failed", { code: "arbitrary", message: "private-output" })).status).toBe(400);
  expect(f.deps.store.failWorkerCheckout).not.toHaveBeenCalled();
  expect((await f.request("checkout-failed", {}, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  expect(f.deps.store.failWorkerCheckout).not.toHaveBeenCalled();
  vi.mocked(f.deps.store.failWorkerCheckout).mockResolvedValue(false);
  expect((await f.request("checkout-failed", {})).status).toBe(401);
});
it("logs a failed turn's closed words, and refuses the agent's own text", async () => {
  const f = fixture(), logger = { warn: vi.fn() }; f.deps.logger = logger;
  const failure = { agent: "codex", kind: "protocol-error", step: "prompt_failed", reason: "provider_error", code: "unsupported_effort", status: 400, answered: false };
  expect((await f.request("turn-failed", failure)).status).toBe(200);
  expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\[cloud-v2\] turn failed \{"workspaceId":"[0-9a-f]{8}",[^\n]+\}$/));
  expect(JSON.parse(logger.warn.mock.calls[0]![0].slice("[cloud-v2] turn failed ".length))).toMatchObject(failure);
  for (const extra of [{ message: "private words" }, { kind: "private words" }, { code: "private words" }])
    expect((await f.request("turn-failed", { ...failure, ...extra })).status).toBe(400);
  expect((await f.request("turn-failed", failure, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  expect(logger.warn).toHaveBeenCalledOnce();
});
it("logs a checkout failure's closed step and reason, and refuses free text in either", async () => {
  const f = fixture(), logger = { warn: vi.fn() };
  f.deps.logger = logger;
  expect((await f.request("checkout-failed", { step: "switch", reason: "local_changes" })).status).toBe(200);
  expect(logger.warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] worker checkout failed",
    { workspaceId: expect.stringMatching(/^.{8}$/), step: "switch", reason: "local_changes" });
  for (const input of [{ step: "switch", reason: "error: Your local changes to file.txt" }, { step: "git switch private", reason: "unknown" },
    { step: "switch", reason: "unknown", message: "private-output" }, { step: "switch" }])
    expect((await f.request("checkout-failed", input)).status).toBe(400);
  expect(f.deps.store.failWorkerCheckout).toHaveBeenCalledTimes(1);
});
it.each(["", "checkout-failure-cause-v10", "checkout-failure-cause-v1"])("offers the checkout failure cause on hello and refreshed config: %s", async feature => {
  const f = fixture();
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const body = await (await f.request(path, input, { "x-zeros-worker-features": feature })).json();
    expect(body.config.checkoutFailureCause).toBe(feature === "checkout-failure-cause-v1" ? 1 : undefined);
    if (!feature) expect(legacyWorkerFrame.safeParse(body.config).success).toBe(true);
  }
});
it.each([[false, "checkout-upstream-v1"], [true, ""], [true, "checkout-upstream-v1"]] as const)("offers checkout upstream reports only when enabled (%s) and advertised (%s)", async (enabled, feature) => {
  const f = fixture();
  if (enabled) f.deps.checkoutUpstream = true;
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const body = await (await f.request(path, input, { "x-zeros-worker-features": feature })).json();
    expect(body.config.checkoutUpstream).toBe(enabled && feature ? 1 : undefined);
  }
});
it.each([[false, "direct-github-v1"], [true, ""], [true, "direct-github-v10"], [true, "direct-github-v1"]] as const)("offers direct GitHub reads only when enabled (%s) and advertised (%s)", async (enabled, feature) => {
  const f = fixture();
  if (enabled) f.deps.directGithub = true;
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const body = await (await f.request(path, input, { "x-zeros-worker-features": feature })).json();
    expect(body.config.directGithub).toBe(enabled && feature === "direct-github-v1" ? 1 : undefined);
  }
});
it.each([[false, "history-cadence-v1"], [true, ""], [true, "history-cadence-v10"], [true, "history-batch-v1,history-cadence-v1"]] as const)("offers the turn history cadence only when enabled (%s) and advertised (%s)", async (enabled, feature) => {
  const f = fixture();
  if (enabled) f.deps.historyCadence = true;
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const body = await (await f.request(path, input, { "x-zeros-worker-features": feature })).json();
    expect(body.config.historyCadence).toBe(enabled && feature.split(",").includes("history-cadence-v1") ? "turn-30s" : undefined);
    if (!feature) expect(legacyWorkerFrame.safeParse(body.config).success).toBe(true);
  }
});
it.each([[false, "history-batch-v1,history-gzip-v1"], [true, ""], [true, "history-gzip-v1"], [true, "history-batch-v1,history-gzip-v10"], [true, "history-batch-v1,history-gzip-v1"]] as const)("offers gzip history batches only when enabled (%s) and advertised beside batches (%s)", async (enabled, feature) => {
  const f = fixture();
  f.deps.store.writeWorkerHistoryBatch = vi.fn(async () => undefined);
  if (enabled) f.deps.historyGzip = true;
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const body = await (await f.request(path, input, { "x-zeros-worker-features": feature })).json();
    expect(body.config.historyGzip).toBe(enabled && feature === "history-batch-v1,history-gzip-v1" ? 1 : undefined);
    if (!feature) expect(legacyWorkerFrame.safeParse(body.config).success).toBe(true);
  }
});
describe("history-gzip-v1 batches", () => {
  const features = { "x-zeros-worker-features": "history-batch-v1,history-gzip-v1" };
  const gzipped = { ...features, "content-encoding": "gzip" };
  // Transcript-like text: ids and prose compress a few times over, as real batches do.
  const text = Array.from({ length: 100 }, () => randomUUID()).join(" reads ");
  const frames = [{ chats: [{ id: "a" }] }, { messages: { chatId: "a", rows: [{ msgId: "m1", kind: "text", payload: JSON.stringify({ text }), createdAt: 1 }] } }];
  const setup = (enabled = true) => {
    const f = fixture();
    f.deps.store.writeWorkerHistoryBatch = vi.fn(async () => undefined);
    if (enabled) f.deps.historyGzip = true;
    return f;
  };

  it("stores exactly what the plain body stores, under the same sequence acknowledgement", async () => {
    const f = setup(), input = { bootId: f.bootId, sequence: 1, frames };
    const plain = await f.request("history/batch", input, features);
    const compressed = await f.post("history/batch", gzipSync(JSON.stringify(input)), gzipped);
    expect(plain.status).toBe(200); expect(compressed.status).toBe(200);
    expect(await compressed.json()).toEqual(await plain.json());
    const calls = vi.mocked(f.deps.store.writeWorkerHistoryBatch!).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]!.slice(0, 5)).toEqual(calls[0]!.slice(0, 5));
  });

  it("refuses gzip from a worker it was not negotiated with, and other encodings, before writing", async () => {
    for (const [f, headers] of [[setup(false), gzipped], [setup(), { ...gzipped, "x-zeros-worker-features": "history-batch-v1" }], [setup(), { ...features, "content-encoding": "br" }]] as const) {
      const response = await f.post("history/batch", gzipSync(JSON.stringify({ bootId: f.bootId, sequence: 1, frames })), headers);
      expect(response.status).toBe(415);
      expect(f.deps.store.writeWorkerHistoryBatch).not.toHaveBeenCalled();
    }
    const f = setup();
    // The single-frame route never takes gzip.
    expect((await f.post("history", gzipSync(JSON.stringify({ t: "history", bootId: f.bootId, sequence: 1, chats: [] })), gzipped)).status).toBe(400);
    expect(f.deps.store.writeWorkerHistory).not.toHaveBeenCalled();
  });

  it("answers 413 for a body that inflates past the frame cap", async () => {
    const f = setup();
    const bomb = gzipSync(Buffer.alloc(CLOUD_V2_MAX_FRAME_BYTES + 1, 0x20));
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    const response = await f.post("history/batch", bomb, gzipped);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: { code: "payload_too_large" } });
    expect(f.deps.store.writeWorkerHistoryBatch).not.toHaveBeenCalled();
  });

  it("answers 413 past the shared compression ratio, under the frame cap, and accepts a large ordinary body", async () => {
    const f = setup();
    const batchOf = (pad: Buffer) => Buffer.concat([pad, Buffer.from(JSON.stringify({ bootId: f.bootId, sequence: 1, frames }))]);
    // 1 MiB of padding: far under the frame cap, but well past the ratio.
    const dense = gzipSync(batchOf(Buffer.alloc(1024 * 1024, 0x20)));
    expect(batchOf(Buffer.alloc(1024 * 1024, 0x20)).byteLength / dense.byteLength).toBeGreaterThan(CLOUD_V2_HISTORY_GZIP_MAX_RATIO);
    expect((await f.post("history/batch", dense, gzipped)).status).toBe(413);
    expect(f.deps.store.writeWorkerHistoryBatch).not.toHaveBeenCalled();
    // About 4 MiB of transcript-like JSON (whitespace between values is still JSON) inflates and is written.
    const ordinary = Buffer.from(JSON.stringify({ bootId: f.bootId, sequence: 1, frames: [{ messages: { chatId: "a", rows: Array.from({ length: 400 }, (_, index) => ({
      msgId: `m${index}`, kind: "text", createdAt: index, payload: JSON.stringify({ text: Array.from({ length: 300 }, () => randomUUID()).join(" ") }) })) } }] }));
    expect(ordinary.byteLength).toBeGreaterThan(4 * 1024 * 1024);
    expect((await f.post("history/batch", gzipSync(ordinary), gzipped)).status).toBe(200);
    expect(f.deps.store.writeWorkerHistoryBatch).toHaveBeenCalledTimes(1);
  });

  it("takes one batch per boot at a time: a concurrent one gets 429 before its body is read, plain or gzip", async () => {
    const f = setup();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.deps.store.writeWorkerHistoryBatch!).mockImplementationOnce(async () => { await held; return undefined; });
    const input = (sequence: number) => ({ bootId: f.bootId, sequence, frames });
    const first = f.post("history/batch", gzipSync(JSON.stringify(input(1))), gzipped);
    await vi.waitFor(() => expect(f.deps.store.writeWorkerHistoryBatch).toHaveBeenCalledTimes(1));
    for (const second of [f.post("history/batch", gzipSync(JSON.stringify(input(3))), gzipped), f.request("history/batch", input(3), features)]) {
      const response = await second;
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: { code: "history_batch_busy" } });
    }
    // Another boot (or another token) is not held up by this one.
    const other = fixture(); other.deps.store.writeWorkerHistoryBatch = vi.fn(async () => undefined); other.deps.historyGzip = true;
    expect((await other.post("history/batch", gzipSync(JSON.stringify({ bootId: other.bootId, sequence: 1, frames })), gzipped)).status).toBe(200);
    release();
    expect((await first).status).toBe(200);
    expect(f.deps.store.writeWorkerHistoryBatch).toHaveBeenCalledTimes(1);
    // The slot frees after success and after a refusal alike.
    vi.mocked(f.deps.store.writeWorkerHistoryBatch!).mockRejectedValueOnce(new HttpError(409, "history_sequence_gap", "gap"));
    expect((await f.post("history/batch", gzipSync(JSON.stringify(input(3))), gzipped)).status).toBe(409);
    expect((await f.post("history/batch", gzipSync("not json"), gzipped)).status).toBe(400);
    expect((await f.post("history/batch", gzipSync(JSON.stringify(input(3))), gzipped)).status).toBe(200);
  });

  it("authenticates the session before inflating more than a small body from an unproven caller", async () => {
    const f = setup();
    const large = gzipSync(JSON.stringify({ bootId: f.bootId, sequence: 1, frames: [0, 1].map(frame => ({ chats: Array.from({ length: 500 }, (_, i) => ({ id: `chat-${frame}-${i}`, title: `${randomUUID()} ${randomUUID()}` })) })) }));
    expect(large.byteLength).toBeLessThan(64 * 1024);
    expect(gunzipSync(large).byteLength).toBeGreaterThan(64 * 1024);
    expect((await f.post("history/batch", large, gzipped)).status).toBe(200);
    expect(f.deps.store.workerSession).toHaveBeenCalledTimes(1);
    expect((await f.post("history/batch", gzipSync(JSON.stringify({ bootId: f.bootId, sequence: 2, frames })), gzipped)).status).toBe(200);
    expect(f.deps.store.workerSession).toHaveBeenCalledTimes(1);
    f.revoke();
    expect((await f.post("history/batch", gzipSync(Buffer.alloc(CLOUD_V2_MAX_FRAME_BYTES + 1, 0x20)), gzipped)).status).toBe(401);
    expect(f.deps.store.writeWorkerHistoryBatch).toHaveBeenCalledTimes(2);
  });

  it("keeps every schema and field check after inflating", async () => {
    const f = setup();
    for (const payload of [Buffer.from("not gzip"), gzipSync("{"), gzipSync(JSON.stringify({ bootId: f.bootId, sequence: 0, frames })),
      gzipSync(JSON.stringify({ bootId: f.bootId, sequence: 1, frames: [{ chatEditAcks: [{ chatId: "a", version: "1" }] }] }))])
      expect((await f.post("history/batch", payload, gzipped)).status).toBe(400);
    expect((await f.post("history/batch", gzipSync(JSON.stringify({ bootId: randomUUID(), sequence: 1, frames })), gzipped)).status).toBe(401);
    expect(f.deps.store.writeWorkerHistoryBatch).not.toHaveBeenCalled();
  });
});
it("keeps an activated workspace's PR reads on the control plane", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  f.deps.directGithub = true;
  const active = { ...(await f.deps.store.workerSession(f.token, f.bootId))!, executionMode: "active" as const };
  vi.mocked(f.deps.store.workerSession).mockResolvedValue(active);
  vi.mocked(f.deps.store.beginWorkerHello).mockResolvedValue(active);
  vi.mocked(f.deps.store.acceptWorkerHello).mockResolvedValue(active);
  vi.mocked(f.deps.store.workerHelloIdentity!).mockResolvedValue(active);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, actingUser: 1 });
  for (const [path, input] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const response = await f.request(path, input, { "x-zeros-worker-features": "acting-user-v1,direct-github-v1" });
    expect(response.status).toBe(200);
    expect((await response.json()).config.directGithub).toBeUndefined();
  }
});
it("reports the first hello from its prior lifecycle state and accepts bounded optional timings without activity", async () => {
  const f = fixture(), original = await f.deps.store.acceptWorkerHello(f.token, f.bootId);
  f.deps.timing = vi.fn();
  vi.mocked(f.deps.store.acceptWorkerHello).mockResolvedValueOnce({ ...original!, helloTiming: { state: "starting", durationMs: 1250 } });
  expect((await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) })).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledWith({ workspaceId: original!.id.slice(0, 8), phase: "worker_hello", state: "starting", durationMs: 1250, configMs: expect.any(Number) });
  expect((await f.request("timing", { phase: "worker_services", durationMs: 23 })).status).toBe(200);
  expect(f.deps.timing).toHaveBeenLastCalledWith({ workspaceId: original!.id.slice(0, 8), phase: "worker_services", durationMs: 23 });
  for (const phase of ["worker_workspace_state", "worker_workspace_metadata", "worker_workspace_remote", "worker_workspace_poll", "worker_workspace_watch"]) {
    expect((await f.request("timing", { phase, durationMs: 23 })).status).toBe(200);
    expect(f.deps.timing).toHaveBeenLastCalledWith({ workspaceId: original!.id.slice(0, 8), phase, durationMs: 23 });
  }
  for (const input of [{ phase: "private-command", durationMs: 1 }, { phase: "worker_services", durationMs: -1 }, { phase: "worker_services", durationMs: 1, token: "do-not-log" }])
    expect((await f.request("timing", input)).status).toBe(400);
  expect((await f.request("timing", { phase: "worker_services", durationMs: 23 }, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
  f.deps.timing = () => { throw new Error("diagnostics unavailable"); };
  expect((await f.request("timing", { phase: "worker_services", durationMs: 23 })).status).toBe(200);
});
it("logs each optional timing phase only once per authorized workspace boot and acknowledges excess", async () => {
  const f = fixture(); f.deps.timing = vi.fn();
  for (let i = 0; i < 20; i++) expect((await f.request("timing", { phase: "worker_services", durationMs: i })).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledTimes(1);
  expect((await f.request("timing", { phase: "worker_checkout", durationMs: 1 })).status).toBe(200);
  expect(f.deps.timing).toHaveBeenCalledTimes(2);
});
it("authenticates each HTTP carrier and fences obsolete boots before credentials or rows", async () => {
  const f = fixture();
  for (const [path, body] of [["activity", { idle: false }], ["history", { t: "history", bootId: f.bootId, sequence: 1, chats: [] }], ["github-token", {}], ["config", undefined]] as const) {
    expect((await f.request(path, body, { authorization: "Bearer invalid" })).status).toBe(401);
    expect((await f.request(path, body, { authorization: f.token })).status).toBe(401);
    expect((await f.request(path, body, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  }
  expect(f.deps.githubToken).not.toHaveBeenCalled(); expect(f.deps.store.writeWorkerHistory).not.toHaveBeenCalled();
});
it("reports the committed login revision for poll repair and retains native history shape", async () => {
  const f = fixture(); f.revise("3");
  expect(await (await f.request("activity", { idle: false })).json()).toEqual({ state: "running", loginRevision: "3" });
  expect(f.deps.store.markActive).toHaveBeenCalledTimes(1);
  const history = { t: "history", bootId: f.bootId, sequence: 1, chats: [{ id: "native-chat" }] };
  expect((await f.request("history", history)).status).toBe(200);
  expect(f.deps.store.writeWorkerHistory).toHaveBeenCalledWith(f.token, f.bootId, 1, { chats: [{ id: "native-chat" }] }, false, false);
  expect((await f.request("history", { ...history, chats: Array.from({ length: 501 }, () => ({ id: "x" })) })).status).toBe(400);
});

it.each([false, true])("records authenticated activity during a GitHub outage with prompt outbox=%s", async prompts => {
  const f = fixture(prompts);
  f.deps.authorizeSource = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "GitHub unavailable"); });
  const response = await f.request("activity", { idle: false });
  expect(response.status).toBe(200);
  expect(f.deps.store.markActive).toHaveBeenCalledTimes(1);
  expect(f.deps.authorizeSource).not.toHaveBeenCalled();
  expect((await f.request("activity", { idle: true })).status).toBe(200);
  expect(f.deps.store.markActive).toHaveBeenCalledTimes(1);
  f.revoke();
  expect((await f.request("activity", { idle: false })).status).toBe(401);
  expect(f.deps.store.markActive).toHaveBeenCalledTimes(1);
});
it("admits hello and configuration refresh without GitHub verification", async () => {
  const f = fixture();
  f.deps.authorizeSource = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "unavailable"); });
  f.deps.continueSource = vi.fn(async () => ({ recheckAt: Date.now() + 60_000 }));
  f.revise("2");
  const response = await f.request("config");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ config: { loginRevision: "2", agents: {} } });
  expect(f.deps.authorizeSource).not.toHaveBeenCalled();
  expect((await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) })).status).toBe(200);
  expect(f.deps.authorizeSource).not.toHaveBeenCalled();
  expect(f.deps.continueSource).not.toHaveBeenCalled();
});
it("discards credential reads made obsolete by a concurrent committed Settings change", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockImplementationOnce(async () => { f.revise("1"); return { ...original, agents: { cursor: { apiKey: "synthetic-old-token" } } }; });
  const response = await f.request("config");
  expect(await response.json()).toMatchObject({ config: { loginRevision: "1", agents: {} } });
});
it("rechecks authority after a slow token provider and returns a typed refusal", async () => {
  const f = fixture();
  vi.mocked(f.deps.githubToken).mockImplementationOnce(async () => { f.revoke(); return { token: "never-disclose", expiresAt: 50 }; });
  const response = await f.request("github-token", {});
  expect(response.status).toBe(401);
  expect(await response.text()).not.toContain("never-disclose");
});

it.each([
  ["github_connection_required", "connection-required"],
  ["github_authorization_expired", "connection-expired"],
  ["github_authorization_changed", "connection-changed"],
  ["github_installation_required", "installation-required"],
  ["github_installation_suspended", "installation-suspended"],
  ["github_cloud_write_denied", "access-denied"],
  ["github_sso_required", "sso-required"],
  ["cloud_source_review_required", "source-review-required"],
  ["github_rate_limited", "rate-limited"],
  ["github_refresh_pending", "unavailable"],
  ["github_refresh_uncertain", "connection-expired"],
])("returns the closed GitHub reason for %s and logs only a safe cause", async (code, reason) => {
  const f = fixture(), logger = { warn: vi.fn() };
  f.deps.logger = logger;
  vi.mocked(f.deps.githubToken).mockRejectedValue(new HttpError(409, code, "PRIVATE_PROVIDER_DETAIL"));
  const response = await f.request("github-token", {});
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: { code: "github_token_unavailable", reason } });
  expect(logger.warn).toHaveBeenCalledOnce();
  // The 8-character workspace prefix ties a failure to its workspace, as the checkout-failed line does.
  expect(logger.warn.mock.calls[0]![1]).toMatchObject({ workspaceId: expect.stringMatching(/^.{8}$/) });
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("PRIVATE_PROVIDER_DETAIL");
  expect(JSON.stringify(logger.warn.mock.calls)).toContain(code);
});

it("keeps source-authorization failures typed at the GitHub credential boundary", async () => {
  const f = fixture();
  f.deps.authorizeSource = vi.fn(async () => { throw new HttpError(409, "cloud_source_review_required", "PRIVATE_SOURCE_DETAIL"); });
  expect(await (await f.request("github-token", {})).json()).toEqual({ error: { code: "github_token_unavailable", reason: "source-review-required" } });
  expect(f.deps.githubToken).not.toHaveBeenCalled();
});

it("delivers managed identity only to workers negotiating it on both config carriers", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const gitIdentity = { name: "Fixture Contributor", email: "123+contributor@users.noreply.github.com" };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, gitIdentity });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "github-pr-v1", "git-identity-v10"]) {
      const frame = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config;
      expect(frame).not.toHaveProperty("gitIdentity");
      expect(legacyWorkerFrame.safeParse(frame).success).toBe(true);
    }
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "git-identity-v1" })).json()).config.gitIdentity).toEqual(gitIdentity);
  }
});

it("negotiates Creator identity independently on both HTTP config carriers", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const active = { ...(await f.deps.store.workerSession(f.token, f.bootId))!, executionMode: "active" as const };
  vi.mocked(f.deps.store.workerSession).mockResolvedValue(active);
  vi.mocked(f.deps.store.beginWorkerHello).mockResolvedValue(active);
  vi.mocked(f.deps.store.acceptWorkerHello).mockResolvedValue(active);
  vi.mocked(f.deps.store.workerHelloIdentity!).mockResolvedValue(active);
  const gitIdentity = { name: "Stored Creator", email: "123+creator@users.noreply.github.com" };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, actingUser: 1, gitIdentitySource: "creator", gitIdentity });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const capability of ["git-identity-v1", "git-identity-v1,creator-commit-identity-v10", "creator-commit-identity-v1"]) {
      const response = await f.request(path, body, { "x-zeros-worker-features": `acting-user-v1,${capability}` });
      expect(response.status).toBe(200);
      const frame = (await response.json()).config;
      if (capability === "creator-commit-identity-v1") expect(frame).toMatchObject({ gitIdentity, gitIdentitySource: "creator" });
      else { expect(frame.gitIdentity).toBeNull(); expect(frame).not.toHaveProperty("gitIdentitySource"); }
    }
  }
});

it("delivers MCP only to feature-advertising workers over both HTTP config carriers", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const mcpServers = [{ id: randomUUID(), name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    expect((await (await f.request(path, body)).json()).config).not.toHaveProperty("mcpServers");
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1" })).json()).config.mcpServers).toEqual(mcpServers);
  }
});

it("delivers tool rules only to workers that enforce them, over both HTTP config carriers (B16)", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const ask = { id: randomUUID(), name: "ask", transport: "http" as const, url: "https://ask.example.test", disabled_tools: ["write"], tool_permissions: { v: 1 as const, tools: { write: "ask" as const } } };
  const defaults = { id: randomUUID(), name: "defaults", transport: "http" as const, url: "https://defaults.example.test", tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const } } };
  const process = { id: randomUUID(), name: "process", transport: "stdio" as const, command: "server", tool_permissions: { v: 1 as const, tools: { drop: "off" as const } } };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers: [ask, defaults, process] });
  const { tool_permissions: _permissions, ...legacy } = ask;
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1" })).json()).config.mcpServers).toEqual([legacy]);
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1,mcp-tool-permissions-v1" })).json()).config.mcpServers)
      .toEqual([ask, defaults, process]);
  }
});

it("delivers a member's own tool rules only to workers that apply them, folded in, never looser, for the rest (U9)", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const linear = { id: randomUUID(), name: "linear", transport: "http" as const, url: "https://linear.example.test", disabled_tools: ["write"],
    tool_permissions: { v: 1 as const, tools: { write: "ask" as const } }, member_tool_permissions: { v: 1 as const, tools: { read: "off" as const } } };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers: [linear] });
  const { member_tool_permissions: _member, ...admin } = linear;
  const folded = { ...admin, disabled_tools: ["write", "read"], tool_permissions: { v: 1, tools: { write: "ask", read: "off" } } };
  const { tool_permissions: _permissions, ...legacy } = folded;
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const servers = async (features: string) =>
      (await (await f.request(path, body, { "x-zeros-worker-features": `prompt-outbox-v1,mcp-v1${features}` })).json()).config.mcpServers;
    expect(await servers(",mcp-tool-permissions-v1,mcp-member-tool-rules-v1")).toEqual([linear]);
    expect(await servers(",mcp-tool-permissions-v1")).toEqual([folded]);
    expect(await servers("")).toEqual([legacy]);
  }
});

it("names each server's account only to workers that read it, over both HTTP config carriers (mcp-tool-account-v1)", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const linear = { id: randomUUID(), name: "linear", transport: "http" as const, url: "https://linear.example.test", auth: "oauth" as const,
    tool_permissions: { v: 1 as const, tools: { write: "ask" as const } }, account: "ada@acme.example" };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers: [linear] });
  const { account: _account, ...unnamed } = linear;
  const { tool_permissions: _permissions, ...legacy } = unnamed;
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const servers = async (features: string) =>
      (await (await f.request(path, body, { "x-zeros-worker-features": `prompt-outbox-v1,mcp-v1${features}` })).json()).config.mcpServers;
    expect(await servers(",mcp-tool-permissions-v1,mcp-member-tool-rules-v1,mcp-tool-account-v1")).toEqual([linear]);
    expect(await servers(",mcp-tool-permissions-v1,mcp-tool-account-v1")).toEqual([linear]);
    expect(await servers(",mcp-tool-permissions-v1,mcp-member-tool-rules-v1")).toEqual([unnamed]);
    expect(await servers("")).toEqual([legacy]);
  }
});

it("delivers the servers a running turn may keep only to workers that support it, over both HTTP config carriers (D87)", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const mcpServers = [{ id: randomUUID(), name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }], mcpKeepRunning = [randomUUID()];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers, mcpKeepRunning });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    expect((await (await f.request(path, body)).json()).config).not.toHaveProperty("mcpKeepRunning");
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1" })).json()).config).not.toHaveProperty("mcpKeepRunning");
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1,mcp-keep-running-v1" })).json()).config.mcpKeepRunning)
      .toEqual(mcpKeepRunning);
  }
});

it("names servers off for this repository only to workers that support it, over both HTTP config carriers (U6)", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  const mcpServers = [{ id: randomUUID(), name: "fixture", transport: "http" as const, url: "https://mcp.example.test" }], mcpOffHere = ["Notion"];
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, mcpServers, mcpOffHere });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1" })).json()).config).not.toHaveProperty("mcpOffHere");
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "prompt-outbox-v1,mcp-v1,mcp-off-here-v1" })).json()).config.mcpOffHere)
      .toEqual(mcpOffHere);
  }
});

it("delivers setup only to supporting workers on hello and config refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, setup: "pnpm install" } });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "mcp-v1", "workspace-setup-v10"])
      expect((await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config.workspace).not.toHaveProperty("setup");
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "mcp-v1, workspace-setup-v1" })).json()).config.workspace.setup).toBe("pnpm install");
  }
});

it("independently gates baseCommit and setup on hello and HTTP config refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace), baseCommit = "a".repeat(40);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, baseCommit, setup: "pnpm install" } });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "workspace-setup-v1", "checkout-v20", "checkout-v2", "mcp-v1, checkout-v2, workspace-setup-v1"]) {
      const workspace = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config.workspace;
      if (features.split(",").some(value => value.trim() === "checkout-v2")) expect(workspace.baseCommit).toBe(baseCommit);
      else expect(workspace).not.toHaveProperty("baseCommit");
      if (features.includes("workspace-setup-v1")) expect(workspace.setup).toBe("pnpm install");
      else expect(workspace).not.toHaveProperty("setup");
    }
  }
});

it("continues an existing source branch only on a worker that can, and starts an older one from that branch", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, workspace: { ...original.workspace, branch: "feature/topic", baseBranch: "main", sourceExisting: true } });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "checkout-v2", "checkout-source-v10"]) {
      const workspace = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config.workspace;
      expect(workspace).not.toHaveProperty("sourceExisting");
      expect(workspace).toMatchObject({ branch: "feature/topic", baseBranch: "feature/topic" });
    }
    const workspace = (await (await f.request(path, body, { "x-zeros-worker-features": "checkout-v2, checkout-source-v1" })).json()).config.workspace;
    expect(workspace).toMatchObject({ branch: "feature/topic", baseBranch: "main", sourceExisting: true });
  }
});

it("fences refreshed MCP authorization by the exact worker boot and never returns provider errors", async () => {
  const f = fixture(), id = randomUUID();
  f.deps.mcpAuthorization = vi.fn(async () => ({ headers: { Authorization: "Bearer fixture-mcp" }, expiresAt: 5000 }));
  expect((await f.request(`mcp/${id}/authorization`, { force: true }, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  expect(f.deps.mcpAuthorization).not.toHaveBeenCalled();
  const response = await f.request(`mcp/${id}/authorization`, { force: true });
  expect(await response.json()).toEqual({ headers: { Authorization: "Bearer fixture-mcp" }, expiresAt: 5000 });
  expect(f.deps.mcpAuthorization).toHaveBeenCalledWith(expect.objectContaining({ repository: "o/r" }), id, true);
  vi.mocked(f.deps.mcpAuthorization).mockImplementationOnce(async () => { f.revoke(); return { headers: { Authorization: "never-disclose" } }; });
  const revoked = await f.request(`mcp/${id}/authorization`, {});
  expect(revoked.status).toBe(401); expect(await revoked.text()).not.toContain("never-disclose");
});

it("refuses an outbox-incompatible worker before accepting its hello", async () => {
  const f = fixture(true), body = { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) };
  expect((await f.request("hello", body)).status).toBe(409);
  expect(f.deps.store.acceptWorkerHello).not.toHaveBeenCalled();
  expect((await f.request("hello", body, { "x-zeros-worker-features": "prompt-outbox-v1" })).status).toBe(200);
  expect(await (await f.request("config")).json()).toMatchObject({ config: { promptOutbox: 1 } });
});

it("registers a long poll before reading, releases it on a hint, and never marks activity", async () => {
  const f = fixture(true);
  let answered = false;
  const response = f.request("prompts/pull", { waitMs: 25_000 }).then(value => { answered = true; return value; });
  await expect.poll(() => f.pull.mock.calls.length).toBe(1);
  expect(answered).toBe(false);
  expect(f.deps.waitForPrompts).toHaveBeenCalledBefore(f.pull);
  f.pull.mockResolvedValueOnce({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
  f.notify();
  expect(await (await response).json()).toEqual({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
  expect(f.cancelWait).toHaveBeenCalledTimes(1);
  expect(f.deps.store.markActive).not.toHaveBeenCalled();
});

it("rechecks worker authority when a long poll wakes", async () => {
  const f = fixture(true);
  const response = f.request("prompts/pull", { waitMs: 25_000 });
  await expect.poll(() => f.pull.mock.calls.length).toBe(1);
  f.revoke(); f.notify();
  expect((await response).status).toBe(401);
  expect(f.pull).toHaveBeenCalledTimes(1);
  expect(f.cancelWait).toHaveBeenCalledTimes(1);
});

it("negotiates questions and Plan only with the exact feature on hello and refresh", async () => {
  const f = fixture(), original = await f.deps.config({} as CloudV2Workspace);
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, agentInteractions: 1 });
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "mcp-v1", "agent-interactions-v10"]) {
      const config = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config;
      expect(config).not.toHaveProperty("agentInteractions"); expect(legacyWorkerFrame.safeParse(config).success).toBe(true);
    }
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "mcp-v1, agent-interactions-v1" })).json()).config.agentInteractions).toBe(1);
  }
});

it.each([false, true])("keeps durable mode payloads compatible with interaction support=%s", async supported => {
  const f = fixture(true), workspaceId = randomUUID();
  const prompts = (["plan", "bypass"] as const).map(permissionMode => ({
    payload: { chatId: permissionMode, userMessageId: permissionMode, agentId: "codex" as const, permissionMode,
      prompt: [{ type: "text" as const, text: "task" }], startedAt: 1 },
    receipt: { workspaceId, chatId: permissionMode, userMessageId: permissionMode, epoch: "0", sequence: "1", acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const },
    deliveryId: randomUUID(),
  }));
  for (const waited of [false, true]) {
    f.pull.mockClear(); f.outcome.mockClear();
    if (waited) f.pull.mockResolvedValueOnce({ prompts: [], stops: [] });
    f.pull.mockResolvedValueOnce({ prompts, stops: [{ chatId: "stopped", epoch: "1" }] });
    const reply = f.request("prompts/pull", { waitMs: waited ? 25_000 : 0 }, {
      "x-zeros-worker-features": supported ? "prompt-outbox-v1,agent-interactions-v1" : "prompt-outbox-v1,agent-interactions-v10",
    });
    if (waited) { await expect.poll(() => f.pull.mock.calls.length).toBe(1); f.notify(); }
    const batch = await (await reply).json() as CloudV2PromptPullReply;
    expect(batch.stops).toEqual([{ chatId: "stopped", epoch: "1" }]);
    if (supported) { expect(batch.prompts).toEqual(prompts); expect(f.outcome).not.toHaveBeenCalled(); }
    else {
      expect(batch.prompts).toHaveLength(1);
      expect(batch.prompts[0].payload).not.toHaveProperty("permissionMode");
      expect(CloudV2PromptSchema.omit({ permissionMode: true }).safeParse(batch.prompts[0].payload).success).toBe(true);
      expect(f.outcome).toHaveBeenCalledOnce();
      expect(vi.mocked(f.deps.store.prompts!.outcome).mock.calls[0][2]).toEqual({ userMessageId: "plan", deliveryId: prompts[0].deliveryId, state: "failed" });
    }
  }
});

it.each([false, true])("keeps review actions away from unsupported workers (%s)", async supported => {
  const f = fixture(true);
  const payload = { chatId: "plan", userMessageId: "review", agentId: "claude" as const, startedAt: 1,
    prompt: [{ type: "text" as const, text: "Approved the plan" }],
    planReview: { id: randomUUID(), decision: "approve" as const } };
  const prompt = { payload, deliveryId: randomUUID(), receipt: {
    workspaceId: randomUUID(), chatId: payload.chatId, userMessageId: payload.userMessageId,
    epoch: "0", sequence: "1", acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const,
  } };
  f.pull.mockResolvedValueOnce({ prompts: [prompt], stops: [] });
  const features = ["prompt-outbox-v1", "agent-interactions-v1", ...(supported ? ["plan-review-v1"] : [])].join(",");
  const reply = await f.request("prompts/pull", { waitMs: 0 }, { "x-zeros-worker-features": features });
  expect((await reply.json()).prompts).toEqual(supported ? [prompt] : []);
  if (supported) expect(f.outcome).not.toHaveBeenCalled();
  else expect(f.outcome).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    { userMessageId: payload.userMessageId, deliveryId: prompt.deliveryId, state: "failed" });
});

it("delivers ordinary prompts to a current worker when the control plane has no plan-review configuration", async () => {
  const f = fixture(true);
  const features = { "x-zeros-worker-features": "prompt-outbox-v1,agent-interactions-v1,plan-review-v1,answer-receipts-v1" };
  const hello = await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }, features);
  expect(hello.status).toBe(200);
  const { config } = await hello.json();
  expect(config).not.toHaveProperty("agentInteractions");
  const payload = { chatId: "chat", userMessageId: "message", agentId: "claude" as const,
    startedAt: 1, prompt: [{ type: "text" as const, text: "Continue with the current task" }] };
  const delivery = { payload, deliveryId: randomUUID(), receipt: {
    workspaceId: config.workspace.id, chatId: payload.chatId, userMessageId: payload.userMessageId,
    epoch: "0", sequence: "1", acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const,
  } };
  f.pull.mockResolvedValueOnce({ prompts: [delivery], stops: [] });
  const response = await f.request("prompts/pull", { waitMs: 0 }, features);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ prompts: [delivery], stops: [] });
  expect(f.outcome).not.toHaveBeenCalled();
});

it("negotiates history replacement only with supporting workers on both config carriers", async () => {
  const f = fixture();
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    const legacy = (await (await f.request(path, body)).json()).config;
    expect(legacy).not.toHaveProperty("historyReplacement");
    expect(legacyWorkerFrame.safeParse(legacy).success).toBe(true);
    expect((await (await f.request(path, body, { "x-zeros-worker-features": "history-replace-v1" })).json()).config.historyReplacement).toBe(1);
  }
});

it("negotiates digests only with both history capabilities on each configuration carrier", async () => {
  const f = fixture();
  f.deps.store.workerHistoryDigests = vi.fn(async () => ({ chats: [] }));
  for (const [path, body] of [["hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }], ["config", undefined]] as const) {
    for (const features of ["", "history-replace-v1", "history-digest-v1"]) {
      const config = (await (await f.request(path, body, { "x-zeros-worker-features": features })).json()).config;
      expect(config).not.toHaveProperty("historyDigest");
    }
    const config = (await (await f.request(path, body, { "x-zeros-worker-features": "history-replace-v1,history-digest-v1" })).json()).config;
    expect(config).toMatchObject({ historyReplacement: 1, historyDigest: 1 });
  }
});

it("validates digest reads without adding a separate worker-session lookup", async () => {
  const f = fixture();
  f.deps.store.workerHistoryDigests = vi.fn(async () => ({ chats: [] }));
  const headers = { "x-zeros-worker-features": "history-replace-v1,history-digest-v1" };
  expect((await f.request("history/digests", {})).status).toBe(404);
  expect((await f.request("history/digests", { workspaceId: "foreign" }, headers)).status).toBe(400);
  expect((await f.request("history/digests", {}, { ...headers, "x-zeros-worker-boot": "invalid" })).status).toBe(401);
  expect(f.deps.store.workerHistoryDigests).not.toHaveBeenCalled();
  expect(await (await f.request("history/digests", {}, headers)).json()).toEqual({ chats: [] });
  expect(f.deps.store.workerHistoryDigests).toHaveBeenCalledExactlyOnceWith(f.token, f.bootId, false);
  expect(f.deps.store.workerSession).not.toHaveBeenCalled();
  vi.mocked(f.deps.store.workerHistoryDigests).mockResolvedValue(null);
  expect((await f.request("history/digests", {}, headers)).status).toBe(401);
});

it("refuses unadvertised history digests before writing", async () => {
  const f = fixture();
  const input = { t: "history", bootId: f.bootId, sequence: 1, messages: { chatId: "chat", rows: [], replace: true, digest: "a".repeat(64) } };
  for (const features of ["", "history-replace-v1", "history-digest-v1"])
    expect((await f.request("history", input, { "x-zeros-worker-features": features })).status).toBe(400);
  expect(f.deps.store.writeWorkerHistory).not.toHaveBeenCalled();
});
it("admits a worker offering only the required wake features with environment, setup, prompts and repositories", async () => {
  const f = fixture(true), original = await f.deps.config({} as CloudV2Workspace);
  const environment = { versionId: randomUUID(), repositoryId: "42", variables: {}, files: [] };
  const workspace = { ...original.workspace, setupScript: "setup.sh", root: "/home/user/o",
    repositories: [{ repository: original.workspace.repository, checkoutPath: original.workspace.checkoutPath,
      branch: "w", baseBranch: "main", github: { repositoryId: "42", repository: original.workspace.repository } }] };
  vi.mocked(f.deps.config).mockResolvedValue({ ...original, environment, workspace });
  const response = await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: f.deps.runtimeSha256 },
    { "x-zeros-worker-features": requiredWakeFeatures(false).join(",") });
  expect(response.status).toBe(200);
  expect((await response.json()).config).toMatchObject({ environment, workspace: {
    setupScript: "setup.sh", repositories: [{ repository: original.workspace.repository }],
  } });
});

it("checks the installed pin again with the features offered at hello, including the previous pin", async () => {
  const f = fixture(), older = "d".repeat(64), previous = "c".repeat(64);
  const body = { bootId: f.bootId, protocol: 2, runtimeSha256: older };
  const offered = { "x-zeros-worker-features": "runtime-update-v1,prompt-outbox-v1" };
  const selected = vi.fn(async (): Promise<string | undefined> => older);
  f.deps.installedRuntime = selected;
  f.deps.previousRuntimeSha256 = previous;
  f.deps.runtimeSha256ForWorkspace = async () => ({ sha256: f.deps.runtimeSha256, channel: true });
  f.deps.store.refuseWorkerRuntime = vi.fn(async () => {});
  const identity = (await f.deps.store.workerHelloIdentity!(f.token))!;
  vi.mocked(f.deps.store.workerHelloIdentity!).mockResolvedValue({ ...identity, state: "starting" });
  expect((await f.request("hello", body, offered)).status).toBe(200);
  expect(selected).toHaveBeenCalledWith(identity.id, false, { sha256: older, features: new Set(["runtime-update-v1", "prompt-outbox-v1"]) });
  selected.mockResolvedValue(undefined);
  expect((await f.request("hello", body, offered)).status).toBe(409);
  expect((await f.request("hello", { ...body, runtimeSha256: previous }, offered)).status).toBe(409);
  expect(f.deps.store.refuseWorkerRuntime).toHaveBeenCalledTimes(2);
  selected.mockClear();
  expect((await f.request("hello", { ...body, runtimeSha256: f.deps.runtimeSha256 }, offered)).status).toBe(200);
  f.deps.runtimeSha256ForWorkspace = async () => ({ sha256: f.deps.runtimeSha256, channel: false });
  expect((await f.request("hello", body, offered)).status).toBe(409);
  expect(selected).not.toHaveBeenCalled();
});
it("accepts the release's previous runtime only for a workspace that runs the channel pin", async () => {
  const f = fixture(), previous = "c".repeat(64);
  const body = { bootId: f.bootId, protocol: 2, runtimeSha256: previous };
  expect((await f.request("hello", body)).status).toBe(409);
  f.deps.previousRuntimeSha256 = previous;
  expect((await f.request("hello", body)).status).toBe(200);
  expect((await f.request("hello", { ...body, runtimeSha256: "d".repeat(64) })).status).toBe(409);
  f.deps.runtimeSha256ForWorkspace = vi.fn(async () => "e".repeat(64));
  expect((await f.request("hello", body)).status).toBe(409);
  f.deps.runtimeSha256ForWorkspace = vi.fn(async () => ({ sha256: "a".repeat(64), channel: false }));
  expect((await f.request("hello", body)).status).toBe(409);
  f.deps.runtimeSha256ForWorkspace = vi.fn(async () => ({ sha256: "a".repeat(64), channel: true }));
  expect((await f.request("hello", body)).status).toBe(200);
});
it("marks a starting workspace whose worker runtime is refused, so its next step installs the pin", async () => {
  const f = fixture(true);
  f.deps.store.refuseWorkerRuntime = vi.fn(async () => {});
  const body = { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) };
  expect((await f.request("hello", { ...body, runtimeSha256: "b".repeat(64) })).status).toBe(409);
  expect((await f.request("hello", body)).status).toBe(409);
  expect(f.deps.store.refuseWorkerRuntime).toHaveBeenCalledTimes(2);
  expect(f.deps.store.refuseWorkerRuntime).toHaveBeenCalledWith(f.token);
  expect((await f.request("hello", body, { "x-zeros-worker-features": "prompt-outbox-v1" })).status).toBe(200);
  expect(f.deps.store.refuseWorkerRuntime).toHaveBeenCalledTimes(2);
});
it("summarizes history writes per boot minute under an opaque key", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  try {
    const f = fixture(), timing = vi.fn();
    f.deps.timing = timing;
    const routes = new Hono();
    routes.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status) : c.json({ error: { code: "internal" } }, 500));
    routes.route("/", createCloudV2WorkerRoutes(f.deps));
    const post = (body: unknown) => routes.request("/v2/cloud/worker/history", { method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "x-zeros-worker-boot": f.bootId, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ t: "history", bootId: f.bootId, sequence: 1, chats: [{ id: "a" }] })).status).toBe(200);
    expect((await post({ t: "history", bootId: f.bootId, sequence: 2, messages: { chatId: "a", rows: [] } })).status).toBe(200);
    vi.mocked(f.deps.store.writeWorkerHistory).mockRejectedValueOnce(new HttpError(409, "history_sequence_gap", "gap"));
    expect((await post({ t: "history", bootId: f.bootId, sequence: 4, chats: [{ id: "a" }] })).status).toBe(409);
    // A refused credential is not a history write: it must not create or count toward a key.
    vi.mocked(f.deps.store.writeWorkerHistory).mockRejectedValueOnce(new HttpError(401, "worker_boot_changed", "changed"));
    expect((await post({ t: "history", bootId: f.bootId, sequence: 5, chats: [{ id: "a" }] })).status).toBe(401);
    vi.advanceTimersByTime(60_000);
    const records = timing.mock.calls.map(([record]) => record).filter(record => record.phase === "history_window");
    expect(records).toEqual([expect.objectContaining({ counters: expect.objectContaining({ requests: 3, frames: 3, chatOnlyFrames: 2, failures: 1, writeCount: 3 }) })]);
    expect(records[0].workspaceId).toMatch(/^b:[0-9a-f]{6}$/);
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain(f.bootId.slice(0, 6));
  } finally { vi.useRealTimers(); }
});

describe("a pull request the worker's agent created", () => {
  const reporting = (executionMode?: "active") => {
    const f = fixture();
    const record = vi.fn(async (_input: unknown): Promise<{ prNumber: number | null }> => ({ prNumber: 7 }));
    Object.assign(f.deps, { githubPullRequest: record });
    if (executionMode) {
      const original = vi.mocked(f.deps.store.workerSession).getMockImplementation()!;
      vi.mocked(f.deps.store.workerSession).mockImplementation(async (value, boot) => {
        const workspace = await original(value, boot);
        return workspace && { ...workspace, executionMode };
      });
    }
    return { ...f, record };
  };
  const held = () => {
    let release!: (value: { prNumber: number | null }) => void, fail!: (error: unknown) => void;
    const promise = new Promise<{ prNumber: number | null }>((resolve, reject) => { release = resolve; fail = reject; });
    return { promise, release, fail };
  };

  it("runs the control plane's own lookup under the workspace's creator, and answers its result", async () => {
    const f = reporting();
    const response = await f.request("github-pull-request", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ prNumber: 7 });
    expect(f.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: expect.any(String) }));
    expect(Object.keys(vi.mocked(f.record).mock.calls[0]![0] as object).sort()).toEqual(["userId", "workspace"]);
  });

  it("takes no URL or number from the worker", async () => {
    const f = reporting();
    expect((await f.request("github-pull-request", { url: "https://github.com/o/r/pull/7" })).status).toBe(400);
    expect((await f.request("github-pull-request", { prNumber: 7 })).status).toBe(400);
    expect(f.record).not.toHaveBeenCalled();
  });

  it("shares one lookup between concurrent reports, answering each with its result", async () => {
    const f = reporting();
    const lookup = held();
    f.record.mockReturnValueOnce(lookup.promise);
    const first = f.request("github-pull-request", {}), second = f.request("github-pull-request", {});
    await vi.waitFor(() => expect(vi.mocked(f.deps.store.workerSession)).toHaveBeenCalledTimes(2));
    lookup.release({ prNumber: 9 });
    const answers = await Promise.all([first, second]);
    expect(await Promise.all(answers.map(response => response.json()))).toEqual([{ prNumber: 9 }, { prNumber: 9 }]);
    expect(f.record).toHaveBeenCalledOnce();
    // Settled: the next report runs its own.
    expect(await (await f.request("github-pull-request", {})).json()).toEqual({ prNumber: 7 });
    expect(f.record).toHaveBeenCalledTimes(2);
  });

  it("drops a failed lookup so the next report runs its own", async () => {
    const f = reporting();
    const lookup = held();
    f.record.mockReturnValueOnce(lookup.promise);
    const first = f.request("github-pull-request", {}), second = f.request("github-pull-request", {});
    await vi.waitFor(() => expect(vi.mocked(f.deps.store.workerSession)).toHaveBeenCalledTimes(2));
    lookup.fail(new HttpError(503, "github_unavailable", "GitHub is unavailable."));
    expect((await Promise.all([first, second])).map(response => response.status)).toEqual([503, 503]);
    expect((await f.request("github-pull-request", {})).status).toBe(200);
    expect(f.record).toHaveBeenCalledTimes(2);
  });

  it("looks up each repository of a workspace of several on its own", async () => {
    const f = reporting();
    const lookup = held();
    f.record.mockReturnValueOnce(lookup.promise);
    const first = f.request("github-pull-request", {}), other = f.request("github-pull-request", { repository: "o/other" });
    await vi.waitFor(() => expect(f.record).toHaveBeenCalledTimes(2));
    expect(f.record.mock.calls[1]![0]).toMatchObject({ repository: "o/other" });
    lookup.release({ prNumber: 9 });
    await Promise.all([first, other]);
  });

  it("bounds reports per worker before the session check: a burst of three, then one a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const f = reporting();
      const statuses = [];
      for (let index = 0; index < 5; index++) statuses.push((await f.request("github-pull-request", {})).status);
      expect(statuses).toEqual([200, 200, 200, 429, 429]);
      expect(vi.mocked(f.deps.store.workerSession)).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(30_000);
      expect((await f.request("github-pull-request", {})).status).toBe(429);
      vi.advanceTimersByTime(30_000);
      expect((await f.request("github-pull-request", {})).status).toBe(200);
      expect(f.record).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });

  it("acts in a shared workspace as the person whose turn created it, and needs that turn", async () => {
    const f = reporting("active");
    const githubActor = vi.fn(async () => "33333333-3333-4333-8333-333333333333");
    Object.assign(f.deps, { execution: { githubActor } });
    expect((await f.request("github-pull-request", {})).status).toBe(409);
    expect(f.record).not.toHaveBeenCalled();
    const contextId = randomUUID();
    expect((await f.request("github-pull-request", { contextId })).status).toBe(200);
    expect(githubActor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bootId: f.bootId }), contextId);
    expect(f.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "33333333-3333-4333-8333-333333333333" }));
  });

  it("refuses another worker's token", async () => {
    const f = reporting();
    f.revoke();
    expect((await f.request("github-pull-request", {})).status).toBe(401);
    expect(f.record).not.toHaveBeenCalled();
  });
});

it("only a configured issuer and the current authenticated boot can ask for a Drive ticket", async () => {
  const input = { projects: [{ project: randomUUID(), kind: "project" }] };
  expect((await fixture().request("drive/ticket", input)).status).toBe(404);
  const cloud = vi.fn(async () => ({ ticket: "example", expires: 100, drives: [], origin: "https://example.invalid" }));
  const f = fixture(false, { cloud });
  expect((await f.request("drive/ticket", input)).status).toBe(200);
  expect((await f.request("drive/ticket", input, { "x-zeros-worker-boot": randomUUID() })).status).toBe(401);
  f.revoke();
  expect((await f.request("drive/ticket", input)).status).toBe(401);
  expect(cloud).toHaveBeenCalledTimes(1);
});

it("offers the separate stop helper only when enabled and never echoes its grants on an error", async () => {
  const payload = new TextEncoder().encode(JSON.stringify({ op: "ticket" }));
  expect((await fixture().post("small-backup", payload)).status).toBe(404);
  const handle = vi.fn(async () => ({ ok: true as const }));
  const f = fixture(false, undefined, handle);
  const response = await f.post("small-backup", payload);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(handle).toHaveBeenCalledWith(f.token, { op: "ticket" }, expect.any(AbortSignal));
  handle.mockRejectedValueOnce(new Error("private"));
  const failure = await f.post("small-backup", payload);
  expect(failure.status).toBe(401);
  expect(await failure.text()).not.toContain("private");
});

it.each([
  [false, true, "a worker without Drive support"],
  [true, false, "a server without a signing key"],
  [true, true, "a supported worker and configured server"],
] as const)("gates the Drive configuration for %s / %s (%s)", async (supported, configured) => {
  const f = fixture(false, configured ? { cloud: vi.fn() } : undefined);
  f.w.projectId = randomUUID();
  f.w.privateOwnerUserId = f.w.creatorUserId!;
  const headers = { "x-zeros-worker-features": supported ? "drive-v1" : "" };
  for (const response of [
    await f.request("hello", { bootId: f.bootId, protocol: 2, runtimeSha256: "a".repeat(64) }, headers),
    await f.request("config", undefined, headers),
  ]) {
    expect(response.status).toBe(200);
    const { config } = (await response.json()) as { config: Record<string, unknown> };
    if (supported && configured) expect(config.drive).toEqual({ project: f.w.projectId, private: true });
    else expect(config).not.toHaveProperty("drive");
  }
});

it("offers only the project on a machine whose disk can later be shared", async () => {
  const f = fixture(false, { cloud: vi.fn() });
  f.w.projectId = randomUUID();
  const reply = await f.request("config", undefined, { "x-zeros-worker-features": "drive-v1" });
  expect(await reply.json()).toMatchObject({ config: { drive: { project: f.w.projectId, private: false } } });
});
