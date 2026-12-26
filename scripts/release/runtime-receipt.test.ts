import { describe, expect, it, vi } from "vitest";
import { runtimeReleaseIdentity } from "../../apps/control-plane/src/cloud/runtime-release";
import { completeRuntimePublication, prepareRuntimePublication } from "./runtime-proof";
import { readAlphaReceipt, requireCheckedReceipt } from "./runtime-receipt";

const repository = "example/project", sourceSha = "1".repeat(40), earlier = "2".repeat(40);
function fixture(kept = false) {
  const built = kept ? earlier : sourceSha, now = new Date().toISOString();
  const config = { channel: "alpha" as const, action: "publish" as const, repository, workflowSha: built, branch: "main",
    runId: "12", runAttempt: 2, sourceSha: built, expectedCpSha: built, expectedRuntimeSha256: "a".repeat(64) };
  const manifest = { version: 1 as const, repository, sourceSha: built, sha256: "b".repeat(64), sourceSha256: "c".repeat(64), bytes: 100 };
  const prepared = prepareRuntimePublication(config, manifest);
  const receipt = { version: 1 as const, status: "success" as const, channel: config.channel, action: config.action, repository,
    workflowSha: built, cpSourceSha: built, runId: "12", runAttempt: 2, previousRuntimeSha256: config.expectedRuntimeSha256,
    runtime: prepared.release, deploymentId: "deployment", completedAt: new Date().toISOString() };
  const qualification = completeRuntimePublication(prepared, receipt);
  const id = kept ? 13 : 12, repo = { full_name: repository };
  const run = { id, run_attempt: 2, head_sha: sourceSha, head_branch: "main", path: ".github/workflows/release-alpha.yml",
    event: "push", status: "completed", conclusion: "success", repository: repo, head_repository: repo };
  const producer = kept ? { ...run, id: 12, head_sha: built } : run;
  const job = (name: string, steps: string[] = [], conclusion = "success", owner = run) => ({
    name: "Alpha publication / " + name, run_id: owner.id, run_attempt: 2, head_sha: owner.head_sha, status: "completed", conclusion,
    steps: steps.map(name => ({ name, conclusion: "success" })),
  });
  const published = [job("Cloud runtime / Runtime archive build", ["Build exact runtime", "Save runtime archive"], "success", producer),
    job("Cloud runtime / Runtime release transaction", ["Qualify and pin runtime", "Save runtime receipt"], "success", producer)];
  const jobs = [job("Hosted promotion (alpha) / Hosted mutation", ["Save success receipt"]), job("Resolve cloud runtime", ["Resolve exact runtime"]),
    job("Publish Alpha feed"), ...(kept ? [job("Cloud runtime", [], "skipped")] : published)];
  const hosted = { version: 1, status: "success", channel: "alpha", sourceSha, branch: "main", repository, runId: String(id), runAttempt: "2",
    completedAt: now, railwayDeploymentId: "deployment", pages: [], cloudRequired: true,
    migration: { mode: "execute", database: "alpha", branch: { name: "alpha", production: true }, ledger: "verified",
      backup: { id: "backup", state: "success" }, controlledApprovals: [], pendingMigrations: [], applied: [], role: { deleted: true } },
    backend: { version: 1, ready: true, channel: "alpha", sourceSha, maintenance: false, cloud: { enabled: true, state: "healthy", ready: true },
      migrations: { head: "0001_head.sql", expectedHead: "0001_head.sql", state: "current", manifestSha256: "a".repeat(64) },
      ...runtimeReleaseIdentity(kept ? { sha256: manifest.sha256, release: prepared.release } : { sha256: config.expectedRuntimeSha256 }) } };
  const artifact = (id: number, name: string, owner = run) => ({ id, name, expired: false, created_at: now, workflow_run: { id: owner.id, head_sha: owner.head_sha } });
  const hostedFile = artifact(10, "hosted-promotion-alpha-" + sourceSha);
  const proof = artifact(11, "runtime-release-12-2", producer), build = artifact(12, "runtime-archive-12-2", producer);
  const artifacts = [hostedFile, ...kept ? [] : [proof, build]];
  const read = vi.fn(async (path: string) => {
    if (path.includes("/workflows/")) return { total_count: 1, workflow_runs: [run] };
    const own = path.startsWith("/actions/runs/" + id + "/") || path === "/actions/runs/" + id;
    if (path.includes("/jobs?")) {
      const rows = own ? jobs : published;
      return { total_count: rows.length, jobs: rows };
    }
    if (path.includes("/artifacts?")) {
      const rows = own ? artifacts : [proof, build];
      return { total_count: rows.length, artifacts: rows };
    }
    return own ? run : producer;
  });
  const buildRecord = { version: 1, repository, workflowSha: built, runId: "12", runAttempt: 2, manifest: structuredClone(manifest) };
  const download = vi.fn(async (_id: number, _name: string, file: string) => structuredClone(file === "hosted-receipt.json" ? hosted :
    file === "runtime-receipt.json" ? receipt : file === "runtime-build.json" ? buildRecord : qualification));
  return { run, producer, jobs, hosted, hostedFile, receipt, qualification, buildRecord, build, proof, artifacts, read,
    check: () => readAlphaReceipt({ sourceSha, repository, read, token: "", download, verifyBuild: true }) };
}

describe("the release commit's Alpha receipt", () => {
  it.each([false, true])("selects the verified producer (kept %s)", async kept => {
    const f = fixture(kept), result = await f.check();
    expect(result.release).toEqual(f.receipt.runtime);
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.release.sourceSha).toBe(kept ? earlier : sourceSha);
  });
  it.each([
    ["workflow", { path: ".github/workflows/other.yml" }], ["event", { event: "workflow_dispatch" }],
    ["branch", { head_branch: "other" }], ["fork", { head_repository: { full_name: "fork/project" } }],
    ["repository", { repository: { full_name: "fork/project" } }], ["commit", { head_sha: earlier }],
    ["red", { conclusion: "failure" }], ["cancelled", { conclusion: "cancelled" }],
  ])("rejects an Alpha run with wrong %s", async (_, patch) => {
    const f = fixture(); Object.assign(f.run, patch);
    await expect(f.check()).rejects.toThrow();
  });
  it("refuses an old green attempt after a rerun", async () => {
    const f = fixture(true); f.producer.run_attempt++;
    await expect(f.check()).rejects.toThrow(/latest attempt/);
  });
  it("checks the hosted filename against the embedded commit", async () => {
    const f = fixture(true); f.hosted.sourceSha = earlier;
    await expect(f.check()).rejects.toThrow();
  });
  it("refuses a different runtime inside the publication", async () => {
    const f = fixture(); f.receipt.runtime.sha256 = "0".repeat(64);
    await expect(f.check()).rejects.toThrow();
  });
  it("requires an explicit skip when no worker was built", async () => {
    const f = fixture(true); f.jobs.pop();
    await expect(f.check()).rejects.toThrow();
  });
  it("rejects duplicate receipts", async () => {
    const f = fixture(); f.artifacts.push({ ...f.proof, id: 99 });
    await expect(f.check()).rejects.toThrow();
  });
  it("refuses missing or expired 30-day build evidence", async () => {
    const f = fixture(true); f.build.expired = true;
    await expect(f.check()).rejects.toThrow(/30 days/);
  });
  it("refuses a substituted build manifest before hosted changes", async () => {
    const f = fixture(); f.buildRecord.manifest.sha256 = "0".repeat(64);
    await expect(f.check()).rejects.toThrow(/build/);
  });
  it("rejects a stale hosted receipt from a previous attempt", async () => {
    const f = fixture(true); f.hosted.runAttempt = "1";
    await expect(f.check()).rejects.toThrow(/latest attempt/);
  });
  it("rejects publication by another workflow even on a kept worker", async () => {
    const f = fixture(true); f.producer.path = ".github/workflows/another.yml";
    await expect(f.check()).rejects.toThrow();
  });
  it("refuses receipts beyond 90 days", async () => {
    const f = fixture(true); f.hosted.completedAt = new Date(Date.now() - 90 * 86400000 - 1).toISOString();
    await expect(f.check()).rejects.toThrow(/90 days/);
  });
  it("refuses switched evidence even for identical worker bytes", async () => {
    const f = fixture(true), chosen = await f.check(); f.hostedFile.id++;
    expect(() => requireCheckedReceipt(chosen.fingerprint, chosen.release.sha256, chosen)).not.toThrow();
    const changed = await f.check();
    expect(() => requireCheckedReceipt(chosen.fingerprint, chosen.release.sha256, changed)).toThrow(/changed/);
  });
});
