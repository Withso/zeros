import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GITHUB_TOKEN_HOLD_FEATURE, GITHUB_TOKEN_LONG_HOLD_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../worker";
import { HybridTransport } from "../hybrid-transport";
import { askpass, gitCredential, runGh } from "../credentials/client";
import { githubTokenHash } from "../credentials/github";
import { config } from "./worker-fixtures";

const PROMPT = "Password for 'https://x-access-token@github.com': ";

it("serves Git and gh from one held grant until a login revision change or a rejected token replaces it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const directory = await mkdtemp(join(tmpdir(), "worker-github-hold-")), tokenFile = join(directory, "worker-token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  let configuration = { ...config, githubPullRequests: 1 as const, githubUserTokens: 1 as const };
  const requests: Array<{ failedTokenSha256?: string; features: string[] }> = [];
  let issued = 0, configReads = 0, socket = "";
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split("/").at(-1);
    if (path === "hello" || path === "config") { configReads++; return Response.json({ config: configuration }); }
    if (path === "github-token") {
      const body = JSON.parse(String(init?.body));
      requests.push({ ...(body.failedTokenSha256 ? { failedTokenSha256: body.failedTokenSha256 } : {}),
        features: String(new Headers(init?.headers).get("x-zeros-worker-features")).split(",") });
      return Response.json({ token: `fixture-held-${++issued}`, expiresAt: Date.now() + 15 * 60_000 });
    }
    if (path === "activity") return Response.json({ state: "running", loginRevision: configuration.loginRevision });
    return Response.json({ sequence: 1 });
  };
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64), tokenFile,
    publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, fetch: fetcher });
  const worker = new CloudWorker({ directory: join(directory, "state"), homeDirectory: directory, transport, drivers: {},
    githubFetch: async () => new Response(null, { status: 200 }), prepareCheckout: async (_workspace, env) => { socket = env.GH_ZEROS_BROKER_SOCKET!; } });
  const gh = () => runGh(["pr", "view"], { GH_ZEROS_BROKER_SOCKET: socket }, async (_args, env) => { expect(env.GH_TOKEN).toBe(`fixture-held-${issued}`); return 0; });
  try {
    worker.start(); await vi.waitFor(() => expect(socket).not.toBe(""));
    expect(await Promise.all([askpass(PROMPT, socket), askpass(PROMPT, socket), askpass(PROMPT, socket)])).toEqual(Array(3).fill("fixture-held-1"));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.features).toContain(GITHUB_TOKEN_HOLD_FEATURE);

    // Within the grant: a later Git command and gh run share it without another request.
    vi.setSystemTime(Date.now() + 9 * 60_000);
    expect(await askpass(PROMPT, socket)).toBe("fixture-held-1");
    expect(await gh()).toBe(0);
    expect(requests).toHaveLength(1);

    // A GitHub disconnect or account switch arrives as a new login revision: the held grant is dropped at once.
    configuration = { ...configuration, loginRevision: "1" };
    const reads = configReads;
    await transport.send({ t: "idle", idle: false });
    await expect.poll(() => configReads).toBeGreaterThan(reads);
    await worker.flush();
    expect(await askpass(PROMPT, socket)).toBe("fixture-held-2");
    expect(requests).toHaveLength(2);

    // GitHub refusing the held token drops it; the replacement is asked for by the rejected token's digest.
    const rejected = "fixture-held-2";
    expect(await gitCredential("erase", `protocol=https\nhost=github.com\npassword=${rejected}\n\n`, socket)).toBe("");
    expect(requests).toHaveLength(3);
    expect(requests[2]!.failedTokenSha256).toBe(githubTokenHash("fixture-held-2"));
    expect(await askpass(PROMPT, socket)).toBe("fixture-held-3");
    expect(await gh()).toBe(0);
    expect(requests).toHaveLength(3);
  } finally { await worker.dispose(); vi.useRealTimers(); await rm(directory, { recursive: true, force: true }); }
});

it("holds a Conductor-length grant until five minutes before it ends, and drops it on a seen login revision even when that configuration cannot be read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const directory = await mkdtemp(join(tmpdir(), "worker-github-long-hold-")), tokenFile = join(directory, "worker-token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const configuration = { ...config, githubPullRequests: 1 as const, githubUserTokens: 1 as const };
  const requests: string[][] = [];
  let issued = 0, revision = configuration.loginRevision, configFails = false, configReads = 0, activities = 0, socket = "";
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split("/").at(-1);
    if (path === "hello" || path === "config") {
      configReads++;
      return configFails ? Response.json({ error: { code: "configuration_changing" } }, { status: 503 }) : Response.json({ config: configuration });
    }
    if (path === "github-token") {
      requests.push(String(new Headers(init?.headers).get("x-zeros-worker-features")).split(","));
      // A control plane's v2 hold: two hours of a fresh eight-hour GitHub user token.
      return Response.json({ token: `fixture-long-${++issued}`, expiresAt: Date.now() + 2 * 60 * 60_000 });
    }
    if (path === "activity") { activities++; return Response.json({ state: "running", loginRevision: revision }); }
    return Response.json({ sequence: 1 });
  };
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64), tokenFile,
    publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, fetch: fetcher });
  const worker = new CloudWorker({ directory: join(directory, "state"), homeDirectory: directory, transport, drivers: {},
    githubFetch: async () => new Response(null, { status: 200 }), prepareCheckout: async (_workspace, env) => { socket = env.GH_ZEROS_BROKER_SOCKET!; } });
  const pulse = async () => {
    const before = activities;
    await transport.send({ t: "idle", idle: true }); await transport.send({ t: "idle", idle: false });
    await expect.poll(() => activities).toBeGreaterThan(before);
  };
  try {
    worker.start(); await vi.waitFor(() => expect(socket).not.toBe(""));
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-1");
    expect(requests[0]).toContain(GITHUB_TOKEN_LONG_HOLD_FEATURE);

    // One grant serves Git for 1 h 54 min; five minutes before its deadline the next command asks again.
    vi.setSystemTime(Date.now() + 114 * 60_000);
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-1");
    expect(requests).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-2");
    expect(requests).toHaveLength(2);

    // An activity pulse at the same revision keeps the grant.
    await pulse();
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-2");
    expect(requests).toHaveLength(2);

    // A GitHub disconnect bumps the revision while configuration reads fail: the held grant goes at once anyway.
    configFails = true; revision = String(BigInt(configuration.loginRevision) + 1n);
    const reads = configReads;
    await pulse();
    await expect.poll(() => configReads).toBeGreaterThan(reads);
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-3");
    expect(requests).toHaveLength(3);
    // Seen once: the next pulse at that revision keeps the replacement, which the control plane granted after the change.
    await pulse();
    expect(await askpass(PROMPT, socket)).toBe("fixture-long-3");
    expect(requests).toHaveLength(3);
  } finally { await worker.dispose(); vi.useRealTimers(); await rm(directory, { recursive: true, force: true }); }
});

// Removal from the organization, a lost account or workspace access, or a replaced worker token refuse the session (401);
// a deleted workspace reports so. Either ends the worker (main.ts), and its held grant with it.
it.each([
  ["the session is refused", () => Response.json({ error: { code: "worker_unauthorized" } }, { status: 401 })],
  ["the workspace is being deleted", () => Response.json({ state: "deleting", loginRevision: "0" })],
])("ends a two-hour grant with the worker when %s", async (_name, refusal) => {
  const directory = await mkdtemp(join(tmpdir(), "worker-github-end-")), tokenFile = join(directory, "worker-token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const configuration = { ...config, githubPullRequests: 1 as const, githubUserTokens: 1 as const };
  let refused = false, issued = 0, socket = "", stopped: Promise<void> | undefined;
  const fetcher: typeof fetch = async url => {
    const path = new URL(String(url)).pathname.split("/").at(-1);
    if (path === "hello" || path === "config") return Response.json({ config: configuration });
    if (path === "github-token") return Response.json({ token: `fixture-ending-${++issued}`, expiresAt: Date.now() + 2 * 60 * 60_000 });
    if (path === "activity") return refused ? refusal() : Response.json({ state: "running", loginRevision: configuration.loginRevision });
    return Response.json({ sequence: 1 });
  };
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64), tokenFile,
    publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, fetch: fetcher,
    // As main.ts: these statuses stop the process, disposing the worker.
    onStatus: status => { if (["unauthorized", "stopped"].includes(status)) stopped ??= worker.dispose(); } });
  const worker = new CloudWorker({ directory: join(directory, "state"), homeDirectory: directory, transport, drivers: {},
    githubFetch: async () => new Response(null, { status: 200 }), prepareCheckout: async (_workspace, env) => { socket = env.GH_ZEROS_BROKER_SOCKET!; } });
  try {
    worker.start(); await vi.waitFor(() => expect(socket).not.toBe(""));
    expect(await askpass(PROMPT, socket)).toBe("fixture-ending-1");
    refused = true;
    await transport.send({ t: "idle", idle: true }); await transport.send({ t: "idle", idle: false });
    await vi.waitFor(() => expect(stopped).toBeDefined());
    await stopped;
    await expect(askpass(PROMPT, socket)).rejects.toThrow();
    expect(issued).toBe(1);
  } finally { await worker.dispose(); await rm(directory, { recursive: true, force: true }); }
});
