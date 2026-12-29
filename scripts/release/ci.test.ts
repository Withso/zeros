import { describe, expect, it } from "vitest";
import { assertRequiredCI, requiredCIEvidence, waitForRequiredCI } from "./ci";
import { githubClient } from "./github";

const candidate = { repository: "example/zeros", sourceSha: "a".repeat(40), branch: "main" };
const run = { id: 100, run_attempt: 1, name: "Preflight", path: ".github/workflows/preflight.yml", head_sha: candidate.sourceSha,
  repository: { full_name: candidate.repository }, head_repository: { full_name: candidate.repository }, event: "push", status: "completed", conclusion: "success" };
const evidence = (runs: unknown[]) => requiredCIEvidence(candidate, "preflight.yml", "Preflight", { total_count: runs.length, workflow_runs: runs });
const codeql = { workflow: "CodeQL", runId: 101, attempt: 1, succeeded: true };

describe("exact-source required CI barrier", () => {
  it("never treats another SHA, repository, workflow or untrusted event as proof", () => {
    for (const change of [{ head_sha: "b".repeat(40) }, { repository: { full_name: "fork/zeros" } },
      { head_repository: { full_name: "fork/zeros" } }, { path: ".github/workflows/other.yml" }, { name: "Other" },
      { event: "schedule" }, { event: "workflow_dispatch" }, { id: 0 }, { run_attempt: 0 }]) {
      expect(evidence([{ ...run, ...change }]).succeeded).toBe(false);
    }
  });
  it("a prior success cannot override a newer pending or failed run", () => {
    expect(evidence([run, { ...run, id: 102, conclusion: "failure" }]).succeeded).toBe(false);
    expect(evidence([run, { ...run, id: 102, status: "in_progress", conclusion: null }]).succeeded).toBe(false);
  });
  it("waits through an initial Preflight failure and releases after its successful rerun", async () => {
    let reads = 0;
    const result = await waitForRequiredCI(async () => {
      reads++;
      return [evidence([{ ...run, run_attempt: reads, conclusion: reads === 1 ? "failure" : "success" }]), codeql];
    }, { attempts: 3, sleep: async () => {} });
    expect(reads).toBe(2); expect(result[0].attempt).toBe(2); expect(() => assertRequiredCI(result)).not.toThrow();
  });
  it("fails closed when either required workflow is missing or unsuccessful", async () => {
    expect(() => assertRequiredCI([evidence([run])])).toThrow(/Preflight and CodeQL/);
    await expect(waitForRequiredCI(async () => [evidence([{ ...run, conclusion: "failure" }]), codeql], { attempts: 2, sleep: async () => {} })).rejects.toThrow(/timed out/);
    expect(() => evidence(Array.from({ length: 101 }, () => run))).toThrow(/bound/);
  });
  it("a fresh release rerun accepts a later successful exact-SHA CI attempt without cached failure", async () => {
    let latest = { ...run, conclusion: "failure" };
    const read = async () => [evidence([latest]), codeql];
    await expect(waitForRequiredCI(read, { attempts: 1, sleep: async () => {} })).rejects.toThrow(/timed out/);
    latest = { ...run, run_attempt: 2, conclusion: "success" };
    const result = await waitForRequiredCI(read, { attempts: 1, sleep: async () => {} });
    expect(() => assertRequiredCI(result)).not.toThrow();
    expect(result[0].attempt).toBe(2);
  });
  it("queries all current attempts at the exact commit, not success-filtered history", async () => {
    const requests: string[] = [];
    const client = githubClient(candidate, { GH_TOKEN: "fake-token" }, { fetch: async (url, init) => {
      requests.push(String(url));
      expect(init?.method ?? "GET").toBe("GET");
      const codeQL = String(url).includes("codeql.yml");
      return Response.json({ total_count: 1, workflow_runs: [{ ...run, ...(codeQL ? { name: "CodeQL", path: ".github/workflows/codeql.yml" } : {}) }] });
    } });
    await expect(client.assertRequiredChecks()).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests.every(url => url.includes(`head_sha=${candidate.sourceSha}`) && !url.includes("status=success") && !url.includes("fake-token"))).toBe(true);
  });
});

describe("reusing complete CI for a Production release", () => {
  const release = { ...candidate, releaseBranch: "release/1.2.3" };
  const main = { ...run, head_branch: "main" }, branch = { ...run, head_branch: release.releaseBranch, id: 101 };
  const check = (...rows: unknown[]) => requiredCIEvidence(release, "preflight.yml", "Preflight", { total_count: rows.length, workflow_runs: rows });

  it.each([main, branch])("accepts the complete push on $head_branch while another run is pending", green => {
    expect(check(green, { ...branch, id: 102, status: "queued", conclusion: null })).toMatchObject({ succeeded: true, runId: green.id });
  });
  it("reports the newest failed run and identifies the green run used", () => {
    const result = check(main, { ...branch, conclusion: "failure" });
    expect(result).toMatchObject({ succeeded: true, runId: main.id, warning: expect.stringMatching(/Preflight.*101.*failed.*100/) });
  });
  it.each(["release/1.2", "release/1.2.3-extra", "other/1.2.3", "release/1x2x3"])(
    "keeps the newest run on malformed release branch %s", releaseBranch => {
      const newer = { ...branch, head_branch: releaseBranch, conclusion: "failure" };
      expect(requiredCIEvidence({ ...release, releaseBranch }, "preflight.yml", "Preflight", {
        total_count: 2, workflow_runs: [main, newer],
      })).toMatchObject({ succeeded: false, runId: newer.id });
    });
  it.each(["timed_out", "startup_failure", "action_required", "stale"])(
    "warns about the latest %s with and without another successful run", conclusion => {
      const red = { ...branch, conclusion };
      const warning = expect.stringContaining(`Preflight run 101 attempt 1 concluded ${conclusion}.`);
      expect(check(main, red)).toMatchObject({ succeeded: true, runId: main.id, warning });
      expect(check(red)).toMatchObject({ succeeded: false, warning });
    });
  it.each(["cancelled", "skipped", "neutral", "success"])("does not warn for %s", conclusion => {
    expect(check(main, { ...branch, conclusion }).warning).toBeUndefined();
  });
  it("rejects an older attempt of the same run after a failed rerun", () => {
    expect(check(main, { ...main, run_attempt: 2, conclusion: "failure" })).toMatchObject({ succeeded: false, attempt: 2 });
  });
  it.each([{ event: "pull_request" }, { event: "merge_group" }, { head_branch: "release/1.2.4" }, { head_branch: "feature" },
    { head_branch: undefined }, { status: "in_progress" }, { conclusion: "cancelled" }, { head_sha: "b".repeat(40) },
    { head_repository: { full_name: "fork/zeros" } }, { path: ".github/workflows/ci-full.yml" }])(
    "rejects incomplete or unrelated proof %j", patch => {
      expect(check({ ...main, ...patch })).toMatchObject({ succeeded: false });
    });
  it("does not relax the newest attempt of Release (alpha)", () => {
    const alpha = { ...main, path: ".github/workflows/release-alpha.yml", name: "Release (alpha)" };
    expect(requiredCIEvidence(release, "release-alpha.yml", alpha.name, {
      total_count: 2, workflow_runs: [alpha, { ...alpha, id: 102, conclusion: "failure" }],
    }).succeeded).toBe(false);
  });
});

describe("full release CI and independent operator workflows", () => {
  const source = { ...candidate, branch: "release/1.2.3" };
  const fetch = async (url: string | Request | URL) => {
    const file = String(url).includes("preflight") ? "preflight.yml" : "codeql.yml";
    const green = { ...run, head_branch: "main", path: ".github/workflows/" + file, name: file === "preflight.yml" ? "Preflight" : "CodeQL" };
    return Response.json({ total_count: 2, workflow_runs: [green, { ...green, head_branch: source.branch, id: 101, conclusion: "failure" }] });
  };
  it("reuses the exact main push throughout the release", async () => {
    const client = githubClient(source, { GITHUB_WORKFLOW_REF: `${source.repository}/.github/workflows/release.yml@refs/heads/${source.branch}` }, { fetch });
    await expect(client.assertRequiredChecks()).resolves.toBeUndefined();
    expect((await client.requiredChecks()).map(item => item.runId)).toEqual([100, 100]);
  });
  it("keeps the newest run for independent staff bootstrap on the same branch", async () => {
    const client = githubClient(source, { GITHUB_WORKFLOW_REF: `${source.repository}/.github/workflows/staff-owner-bootstrap.yml@refs/heads/${source.branch}` }, { fetch });
    await expect(client.assertRequiredChecks()).rejects.toThrow(/Preflight/);
  });
});
