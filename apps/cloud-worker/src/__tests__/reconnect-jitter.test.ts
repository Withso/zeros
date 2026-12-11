import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { HybridTransport, type HybridStatus } from "../hybrid-transport";
import { PromptInbox } from "../prompt-inbox";
import * as jitter from "../retry-jitter";
import { equalJitter } from "../retry-jitter";
import type { Agents } from "../agents";
import type { SessionStore } from "../sessions/session-store";
import * as workerToken from "../worker-token";
import { config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** Deterministic [0, 1) source (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The production schedule before jitter: 1 s doubling to the 30 s cap (exponent capped at 5). */
const step = (attempt: number) => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));

async function worker(options: { random?: () => number; respond: (path: string) => Response | undefined }) {
  const directory = await mkdtemp(join(tmpdir(), "reconnect-jitter-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const requests: Array<{ path: string; at: number }> = [], statuses: HybridStatus[] = [];
  const keys = generateKeyPairSync("ed25519");
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64),
    tokenFile, publicKeys: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0,
    heartbeatPhase: Date.now(), onStatus: status => statuses.push(status), ...(options.random ? { random: options.random } : {}),
    fetch: async url => {
      const path = new URL(String(url)).pathname.replace("/v2/cloud/worker/", "");
      requests.push({ path, at: Date.now() });
      const answer = options.respond(path);
      if (answer) return answer;
      if (path === "hello" || path === "config") return Response.json({ config: { ...config, loginRevision: "0" } });
      if (path === "activity") return Response.json({ state: "running", loginRevision: "0" });
      return new Response(null, { status: 404 });
    } });
  transport.start({ open: async () => {}, close: () => {}, frame: async () => {} });
  cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  const times = (path: string) => requests.filter(request => request.path === path).map(request => request.at);
  const gaps = (path: string) => times(path).slice(1).map((at, index) => at - times(path)[index]!);
  return { transport, requests, statuses, times, gaps };
}

const unavailable = () => new Response(null, { status: 503 });

it("R2: workers whose control plane fails at the same instant spread their retries, each within half to all of its old step", async () => {
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const started = Date.now();
  const herd = await Promise.all(Array.from({ length: 16 }, () => worker({ respond: path => path === "hello" ? unavailable() : undefined })));
  await expect.poll(() => herd.every(w => w.times("hello").length === 1)).toBe(true);
  expect(herd.every(w => w.times("hello")[0] === started)).toBe(true);
  // 1 + 2 + 4 + 8 + 16 + 30 + 30 s at most: eight hellos each.
  for (let second = 0; second < 92 && !herd.every(w => w.times("hello").length >= 8); second++) await vi.advanceTimersByTimeAsync(1_000);
  for (const w of herd) {
    const gaps = w.gaps("hello").slice(0, 7);
    expect(gaps).toHaveLength(7);
    gaps.forEach((gap, attempt) => {
      expect(gap).toBeGreaterThanOrEqual(step(attempt) / 2);
      expect(gap).toBeLessThanOrEqual(step(attempt));
    });
    // A single failure is still retried within a second.
    expect(gaps[0]).toBeLessThanOrEqual(1_000);
    expect(new Set(w.statuses)).toEqual(new Set(["credential-unavailable"]));
  }
  // Not in lockstep: neither the first retry nor the eighth hello lands at the same instant for every worker.
  expect(new Set(herd.map(w => w.gaps("hello")[0])).size).toBeGreaterThan(1);
  const eighth = herd.map(w => w.times("hello")[7]!);
  expect(Math.max(...eighth) - Math.min(...eighth)).toBeGreaterThan(1_000);
});

it("R2: with a pinned random source the reconnect waits are exactly equal jitter of the old schedule, and success resets them", async () => {
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const draws: number[] = [], source = seeded(20261211);
  let down = true, activityDown = false;
  const w = await worker({ random: () => { const value = source(); draws.push(value); return value; },
    respond: path => path === "hello" && down || path === "activity" && activityDown ? unavailable() : undefined });
  await expect.poll(() => w.times("hello").length).toBe(1);
  for (let second = 0; second < 92 && w.times("hello").length < 8; second++) await vi.advanceTimersByTimeAsync(1_000);
  const gaps = w.gaps("hello").slice(0, 7);
  expect(gaps).toEqual(draws.slice(0, 7).map((value, attempt) => Math.round(step(attempt) / 2 + value * step(attempt) / 2)));
  // The attempt counter's exponent still caps at 5: the 7th wait uses the same 30 s step as the 6th.
  expect(gaps[6]).toBeGreaterThanOrEqual(15_000);
  down = false;
  for (let second = 0; second < 31 && w.statuses.at(-1) !== "connected"; second++) await vi.advanceTimersByTimeAsync(1_000);
  expect(w.statuses.at(-1)).toBe("connected");
  // A registered worker's next failure starts again from the first step.
  activityDown = true;
  const configs = w.times("config").length, drawn = draws.length;
  await w.transport.send({ t: "idle", idle: false });
  await expect.poll(() => w.statuses.at(-1)).toBe("disconnected");
  activityDown = false;
  const failedAt = w.times("activity").at(-1)!;
  for (let tick = 0; tick < 20 && w.times("config").length === configs; tick++) await vi.advanceTimersByTimeAsync(100);
  expect(w.times("config").at(-1)! - failedAt).toBe(Math.round(500 + draws[drawn]! * 500));
});

it("R2: a registered worker's 401 still reports unauthorized and schedules no reconnect", async () => {
  vi.spyOn(workerToken, "readWorkerToken").mockResolvedValue("synthetic-worker-token");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let refused = false;
  const w = await worker({ random: () => 0, respond: path => path === "activity" && refused ? new Response(null, { status: 401 }) : undefined });
  await expect.poll(() => w.statuses.at(-1)).toBe("connected");
  refused = true;
  await w.transport.send({ t: "idle", idle: false });
  await expect.poll(() => w.statuses.at(-1)).toBe("unauthorized");
  await vi.advanceTimersByTimeAsync(45_000);
  expect(w.requests.filter(request => request.path === "hello" || request.path === "config")).toHaveLength(1);
  expect(w.statuses).not.toContain("disconnected");
});

it("R2: equal jitter stays within [step / 2, step] for every draw, with exact ends and a centred mean", () => {
  expect(equalJitter(1_000, () => 0)).toBe(500);
  expect(equalJitter(1_000, () => 1 - Number.EPSILON)).toBe(1_000);
  expect(equalJitter(30_000, () => 0)).toBe(15_000);
  expect(equalJitter(30_000, () => 1 - Number.EPSILON)).toBe(30_000);
  const random = seeded(7);
  for (const stepMs of [100, 250, 1_000, 2_000, 5_000, 16_000, 30_000]) {
    const samples = Array.from({ length: 10_000 }, () => equalJitter(stepMs, random));
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(stepMs / 2);
    expect(Math.max(...samples)).toBeLessThanOrEqual(stepMs);
    const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
    expect(mean / stepMs).toBeGreaterThan(0.73);
    expect(mean / stepMs).toBeLessThan(0.77);
    // Spread across the whole half: both quarters of it are used.
    expect(samples.some(value => value < stepMs * 0.625)).toBe(true);
    expect(samples.some(value => value > stepMs * 0.875)).toBe(true);
  }
});

it("R2: the prompt inbox jitters its pull and per-call retries over the same steps as before", async () => {
  const steps: number[] = [];
  vi.spyOn(jitter, "equalJitter").mockImplementation(stepMs => { steps.push(stepMs); return 1; });
  let stop!: (chatId: string, throughEpoch: string) => Promise<string>, pulls = 0, stops = 0;
  const store = { onChange: () => () => {}, outboxEntries: () => [] } as unknown as SessionStore;
  const agents = { setOutboxDispatch: (_dispatch?: unknown, stopOutbox?: typeof stop) => { if (stopOutbox) stop = stopOutbox; } } as unknown as Agents;
  const failure = () => Object.assign(new Error("Control plane unavailable."), { status: 503 });
  const inbox = new PromptInbox(store, agents, async (operation, body, signal) => {
    if (operation === "pull") {
      if (++pulls <= 7) throw failure();
      await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    if (operation === "stop") { if (++stops <= 7) throw failure(); return { chatId: (body as { chatId: string }).chatId, epoch: "3" }; }
    return {};
  });
  cleanups.push(() => inbox.dispose());
  inbox.start();
  await expect.poll(() => pulls).toBe(8);
  expect(steps).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000, 5_000]);
  steps.length = 0;
  await expect(stop("chat", "3")).resolves.toBe("3");
  expect(steps).toEqual([100, 200, 400, 800, 1_600, 2_000, 2_000]);
});
