import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GITHUB_TOKEN_HOLD_FEATURE } from "@zeros/protocol/cloud-v2-relay";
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
