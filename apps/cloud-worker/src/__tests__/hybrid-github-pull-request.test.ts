import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HybridTransport } from "../hybrid-transport";
import { config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(answer: number | "network") {
  const directory = await mkdtemp(join(tmpdir(), "hybrid-pr-")), tokenFile = join(directory, "token");
  await writeFile(tokenFile, "synthetic-worker-token", { mode: 0o600 });
  const posts: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/v2/cloud/worker/", "");
    if (path === "github-pull-request") {
      posts.push(JSON.parse(String(init?.body)));
      if (answer === "network") throw new TypeError("fetch failed");
      return answer === 200 ? Response.json({ prNumber: 7 }) : Response.json({ error: { code: "refused" } }, { status: answer });
    }
    if (path === "hello" || path === "config") return Response.json({ config });
    if (path === "activity") return Response.json({ state: "running", loginRevision: "0" });
    return Response.json({ prompts: [], stops: [] });
  };
  const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: config.workspace.id, runtimeSha256: "a".repeat(64), tokenFile,
    publicKeys: [generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()], port: 0, fetch: fetcher, retryBaseMs: 10, retryMaxMs: 20 });
  transport.start({ open: async () => {}, close: () => {}, frame: async () => {} });
  cleanups.push(async () => { await transport.dispose(); await rm(directory, { recursive: true, force: true }); });
  return { transport, posts };
}

it("posts a created PR's repository and context once, and says whether to try again", async () => {
  const cases = [[200, "delivered"], [429, "retry"], [503, "retry"], ["network", "retry"], [404, "refused"], [409, "refused"], [400, "refused"]] as const;
  for (const [answer, outcome] of cases) {
    const f = await fixture(answer);
    const value = { repository: "o/other", contextId: "0f0e0d0c-0b0a-4908-8706-050403020100" };
    expect([answer, await f.transport.reportGithubPullRequest(value)]).toEqual([answer, outcome]);
    expect(f.posts).toEqual([value]);
  }
});
