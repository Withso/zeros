import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { HybridTransport, type HybridStatus } from "../hybrid-transport";
import { config } from "./worker-fixtures";

// The control-plane requests one wake makes (Run 11: a configuration read per wake on top of hello).
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function boot(options: { activityRevision?: string; hello?: (attempt: number) => Response | undefined; runtimeHandoff?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "boot-requests-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const requests: string[] = [], statuses: HybridStatus[] = [], applied: string[] = [];
  let hellos = 0, release!: () => void;
  const applying = new Promise<void>(resolve => { release = resolve; });
  const keys = generateKeyPairSync("ed25519");
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64),
    tokenFile, publicKeys: [keys.publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, retryBaseMs: 1, retryMaxMs: 2,
    heartbeatPhase: Date.now(), onStatus: status => statuses.push(status),
    ...(options.runtimeHandoff ? { runtimeHandoff: { id: "00000000-0000-4000-8000-000000000001", bootId: "00000000-0000-4000-8000-000000000002" } } : {}),
    fetch: async url => {
      const path = new URL(String(url)).pathname.replace("/v2/cloud/worker/", "");
      requests.push(path);
      if (path === "hello") { const refused = options.hello?.(++hellos); if (refused) return refused; }
      if (path === "hello" || path === "config") return Response.json({ config: { ...config, loginRevision: path === "hello" ? "0" : options.activityRevision ?? "0" } });
      if (path === "activity") return Response.json({ state: "running", loginRevision: options.activityRevision ?? "0" });
      return new Response(null, { status: 404 });
    } });
  transport.start({ open: async () => {}, close: () => {}, frame: async raw => {
    const frame = raw as { t: string; loginRevision: string };
    if (frame.t !== "config") return;
    // The hello's configuration takes a while (checkout, services): the worker reports activity meanwhile.
    if (!applied.length) await applying;
    applied.push(frame.loginRevision);
  } });
  cleanups.push(async () => { release(); await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { transport, requests, statuses, applied, release };
}

it("reports activity while the hello's configuration is still applying without reading the configuration again", async () => {
  const b = await boot();
  await expect.poll(() => b.requests).toEqual(["hello"]);
  await b.transport.send({ t: "idle", idle: false });
  await expect.poll(() => b.requests).toEqual(["hello", "activity"]);
  b.release();
  await expect.poll(() => b.statuses.at(-1)).toBe("connected");
  await new Promise(resolve => setTimeout(resolve, 50));
  // Connected while busy: one more busy report, and no configuration read.
  expect(b.requests).toEqual(["hello", "activity", "activity"]);
  expect(b.applied).toEqual(["0"]);
});

it("reads a newer configuration once when the activity reply names a revision past the one being applied", async () => {
  const b = await boot({ activityRevision: "3" });
  await expect.poll(() => b.requests).toEqual(["hello"]);
  await b.transport.send({ t: "idle", idle: false });
  await expect.poll(() => b.requests).toEqual(["hello", "activity", "config"]);
  b.release();
  await expect.poll(() => b.applied).toEqual(["0", "3"]);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(b.requests.filter(path => path === "config")).toHaveLength(1);
});

// The hello route records the boot before it configures: a failure past that point (busy database, token mint,
// authorization retries) leaves the boot recorded, so token re-delivery cannot restart the unit. The process itself
// keeps trying until the error clears.
it.each([503, 401, 409])("keeps retrying a boot whose hello fails (%s) for many attempts and registers once it clears", async status => {
  const b = await boot({ hello: attempt => attempt <= 12 ? new Response(null, { status }) : undefined });
  b.release();
  await expect.poll(() => b.statuses.at(-1)).toBe("connected");
  expect(b.requests.filter(path => path === "hello")).toHaveLength(13);
  expect(new Set(b.statuses)).toEqual(new Set(["credential-unavailable", "connected"]));
});

it("keeps retrying when a worker that registered before restarts during an outage", async () => {
  const first = await boot();
  first.release();
  await expect.poll(() => first.statuses.at(-1)).toBe("connected");
  await first.transport.dispose();
  const restarted = await boot({ hello: attempt => attempt <= 12 ? new Response(null, { status: 503 }) : undefined });
  restarted.release();
  await expect.poll(() => restarted.statuses.at(-1)).toBe("connected");
  expect(restarted.requests.filter(path => path === "hello")).toHaveLength(13);
  expect(new Set(restarted.statuses)).toEqual(new Set(["credential-unavailable", "connected"]));
});

it("keeps retrying a private (runtime handoff) boot's hello as before", async () => {
  const b = await boot({ runtimeHandoff: true, hello: attempt => attempt < 9 ? new Response(null, { status: 503 }) : undefined });
  b.release();
  await expect.poll(() => b.statuses.at(-1)).toBe("connected");
  expect(b.requests.filter(path => path === "hello")).toHaveLength(9);
});
