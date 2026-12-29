import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRepositoryBranches, setOctokitFactoryForTesting, setTokenStoreForTesting } from "../github";
import { countGithubRequests, forgetGithubRateLimits, githubClockOffset, githubRateLimits } from "../github-rate-limit";

const json = (body: unknown, headers: Record<string, string>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const reset = 1_900_000_000;
const limit = (remaining: number, resource = "core") => ({
  "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(reset), "x-ratelimit-resource": resource,
});

beforeEach(() => {
  setOctokitFactoryForTesting(null);
  setTokenStoreForTesting({ get: async () => "fixture", set: async () => {}, clear: async () => {} });
  forgetGithubRateLimits();
});
afterEach(() => { setTokenStoreForTesting(null); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("what GitHub says is left", () => {
  it("is known from every reply, and a counted piece of work counts only its own requests", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => String(input).includes("/branches")
      ? json([], limit(4_200)) : json({ default_branch: "main" }, limit(4_201))));
    const counter = { requests: 0 };
    await countGithubRequests(counter, () => listRepositoryBranches({ owner: "o", repo: "r" }));
    expect(counter.requests).toBeGreaterThan(0);
    const counted = counter.requests;
    await listRepositoryBranches({ owner: "o", repo: "r2" });
    expect(counter.requests).toBe(counted);
    expect(githubRateLimits().core).toMatchObject({ limit: 5_000, resetAt: reset * 1_000 });
    expect(githubRateLimits().graphql).toBeUndefined();
  });

  it("is known from a refusal too, and the requests of failed work are counted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ message: "API rate limit exceeded" }, limit(0), 403)));
    const counter = { requests: 0 };
    await expect(countGithubRequests(counter, () => listRepositoryBranches({ owner: "o", repo: "r" }))).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(counter.requests).toBeGreaterThan(0);
    expect(githubRateLimits().core?.remaining).toBe(0);
  });

  it("belongs to one credential", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => String(input).includes("/branches") ? json([], limit(10)) : json({ default_branch: "main" }, limit(10))));
    await listRepositoryBranches({ owner: "o", repo: "r" });
    expect(githubRateLimits().core?.remaining).toBe(10);
    setTokenStoreForTesting({ get: async () => "another", set: async () => {}, clear: async () => {} });
    expect(githubRateLimits().core).toBeUndefined();
  });

  it("measures how far this computer's clock is from GitHub's", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:10:00Z"), toFake: ["Date"] });
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const headers = { ...limit(10), date: "Thu, 01 Jan 2026 00:07:00 GMT" };
      return String(input).includes("/branches") ? json([], headers) : json({ default_branch: "main" }, headers);
    }));
    await listRepositoryBranches({ owner: "o", repo: "r" });
    expect(githubClockOffset()).toBe(-3 * 60_000);
  });
});
