import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRepositoryBranches, setOctokitFactoryForTesting, setTokenStoreForTesting } from "../github";
import { countGithubRequests, forgetGithubRateLimits, githubNow, githubRateLimits, noteGithubRateLimits, noteGithubRequest, noteGithubResponse } from "../github-rate-limit";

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
    expect(githubRateLimits().core?.limit).toBe(5_000);
    setTokenStoreForTesting({ get: async () => "another", set: async () => {}, clear: async () => {} });
    expect(githubRateLimits().core).toBeUndefined();
  });

  it("is never more than an earlier answer said, less what was asked since", async () => {
    noteGithubRateLimits({ core: { limit: 5_000, remaining: 100, reset }, graphql: { limit: 5_000, remaining: 50, reset } });
    for (let at = 0; at < 3; at++) noteGithubRequest("/repos/{owner}/{repo}");
    noteGithubRequest("/rate_limit");
    expect(githubRateLimits()).toMatchObject({ core: { remaining: 97 }, graphql: { remaining: 50 } });
    // The last of three answers arrives first.
    noteGithubResponse(limit(96));
    noteGithubResponse(limit(98));
    expect(githubRateLimits().core?.remaining).toBe(96);
    noteGithubResponse({ ...limit(4_999), "x-ratelimit-reset": String(reset + 3_600) });
    expect(githubRateLimits().core?.remaining).toBe(4_999);
  });

  it("is told to a counted piece of work before each request, which it can refuse", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => String(input).includes("/branches") ? json([], limit(8)) : json({ default_branch: "main" }, limit(9))));
    await listRepositoryBranches({ owner: "o", repo: "r" });
    vi.mocked(fetch).mockClear();
    noteGithubRateLimits({ core: { limit: 5_000, remaining: 10, reset } });
    const before = vi.fn((left?: { remaining: number }) => { if (left!.remaining < 10) throw new Error("kept"); });
    await expect(countGithubRequests({ requests: 0, before }, () => listRepositoryBranches({ owner: "o", repo: "r" }))).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(before.mock.calls.map(([left]) => left?.remaining)).toEqual([10, 9]);
  });

  it("comes with GitHub's time, which goes on evenly while this computer's clock is corrected", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:10:00Z"), toFake: ["Date", "performance", "setTimeout"] });
    noteGithubResponse({ ...limit(10), date: "Thu, 01 Jan 2026 00:07:00 GMT" });
    vi.setSystemTime(Date.parse("2026-01-03T00:00:00Z"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(githubNow()).toBe(Date.parse("2026-01-01T00:08:00Z"));
  });
});
