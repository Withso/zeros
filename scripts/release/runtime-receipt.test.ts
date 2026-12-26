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

const trusted = /this repository's Alpha release on main for the exact commit/;
const latest = /latest attempt of this Alpha run must succeed/;
const missing = /No verified Alpha receipt from the last 90 days for this commit/;
const invalidRuns = [
  ["workflow", { path: ".github/workflows/other.yml" }, trusted], ["event", { event: "workflow_dispatch" }, trusted],
  ["branch", { head_branch: "other" }, trusted], ["fork", { head_repository: { full_name: "fork/project" } }, trusted],
  ["repository", { repository: { full_name: "fork/project" } }, trusted], ["commit", { head_sha: "3".repeat(40) }, trusted],
  ["red", { conclusion: "failure" }, latest], ["cancelled", { conclusion: "cancelled" }, latest],
] as const;

describe.each([false, true])("the release commit's Alpha receipt (kept %s)", kept => {
  it("recommends a later commit first after a failed attempt", async () => {
    const f = fixture(kept); f.run.conclusion = "failure";
    await expect(f.check()).rejects.toThrow(/Release a later commit.*Only if Alpha still serves this commit.*rerun the entire Alpha workflow/);
  });
  it("selects the verified producer", async () => {
    const f = fixture(kept), result = await f.check();
    expect(result.release).toEqual(f.receipt.runtime);
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.release.sourceSha).toBe(kept ? earlier : sourceSha);
  });
  it.each(invalidRuns)("rejects an Alpha run with wrong %s", async (_, patch, message) => {
    const f = fixture(kept); Object.assign(f.run, patch);
    await expect(f.check()).rejects.toThrow(message);
    expect(f.read).toHaveBeenCalledTimes(1);
  });
  it.each(["Hosted mutation", "Publish Alpha feed", "Resolve cloud runtime"])("requires the successful %s job", async name => {
    for (const failure of ["missing", "red"]) {
      const f = fixture(kept), index = f.jobs.findIndex(job => job.name.endsWith(name));
      expect(index).toBeGreaterThanOrEqual(0);
      if (failure === "missing") f.jobs.splice(index, 1);
      else f.jobs[index].conclusion = "failure";
      await expect(f.check()).rejects.toThrow(latest);
      expect(f.read).toHaveBeenCalledTimes(2);
    }
  });
  it("requires exactly one of a successful publication or an explicit skip", async () => {
    const f = fixture(kept);
    f.jobs.splice(f.jobs.findIndex(job => job.name.includes("Cloud runtime")));
    await expect(f.check()).rejects.toThrow(latest);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it("rejects conflicting publication and skip jobs", async () => {
    const f = fixture(kept);
    const other = fixture(!kept).jobs.at(-1)!;
    f.jobs.push({ ...other, run_id: f.run.id });
    await expect(f.check()).rejects.toThrow(latest);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it("checks the hosted filename against the embedded commit", async () => {
    const f = fixture(kept); f.hosted.sourceSha = earlier;
    await expect(f.check()).rejects.toThrow(missing);
  });
  it("refuses a different runtime inside the publication", async () => {
    const f = fixture(kept); f.receipt.runtime.sha256 = "0".repeat(64);
    await expect(f.check()).rejects.toThrow(missing);
  });
  it("checks publication intent independently of matching receipts", async () => {
    const f = fixture(kept); f.qualification.intent.previousRuntimeSha256 = "9".repeat(64);
    await expect(f.check()).rejects.toThrow(/does not prove the exact intent and successful pin/);
  });
  it("rejects duplicate receipts", async () => {
    const f = fixture(kept); f.artifacts.push({ ...f.hostedFile, id: 99 });
    await expect(f.check()).rejects.toThrow(missing);
  });
  it("refuses missing or expired 30-day build evidence", async () => {
    const f = fixture(kept); f.build.expired = true;
    await expect(f.check()).rejects.toThrow(/build proof is missing or expired.*30 days/);
  });
  it("refuses a substituted build manifest before hosted changes", async () => {
    const f = fixture(kept); f.buildRecord.manifest.sha256 = "0".repeat(64);
    await expect(f.check()).rejects.toThrow(/build proof is missing or expired/);
  });
  it("rejects a stale hosted receipt from a previous attempt", async () => {
    const f = fixture(kept); f.hosted.runAttempt = "1";
    await expect(f.check()).rejects.toThrow(latest);
  });
  it("refuses receipts beyond 90 days", async () => {
    const f = fixture(kept); f.hosted.completedAt = new Date(Date.now() - 90 * 86400000 - 1).toISOString();
    await expect(f.check()).rejects.toThrow(missing);
  });
  it("refuses switched evidence even for identical worker bytes", async () => {
    const f = fixture(kept), chosen = await f.check(); f.hostedFile.id = 99;
    expect(() => requireCheckedReceipt(chosen.fingerprint, chosen.release.sha256, chosen)).not.toThrow();
    const changed = await f.check();
    expect(() => requireCheckedReceipt(chosen.fingerprint, chosen.release.sha256, changed)).toThrow(/changed/);
  });
  it.each(["release", "producer"])("detects a replaced artifact during the %s read", async owner => {
    const f = fixture(kept), run = owner === "release" ? f.run : f.producer;
    const original = f.read.getMockImplementation()!;
    let lists = 0;
    f.read.mockImplementation(async path => {
      const page = await original(path);
      if (path.startsWith(`/actions/runs/${run.id}/artifacts?`) && ++lists === 2 && "artifacts" in page) {
        const target = owner === "release" ? f.hostedFile : f.proof;
        return { ...page, artifacts: page.artifacts.map(file => file === target ? { ...file, id: 100 } : file) };
      }
      return page;
    });
    await expect(f.check()).rejects.toThrow(missing);
  });
  it.each(["release", "producer"])("detects a rerun during the %s read", async owner => {
    const f = fixture(kept), run = owner === "release" ? f.run : f.producer;
    const original = f.read.getMockImplementation()!;
    let reads = 0;
    f.read.mockImplementation(async path => {
      if (path === `/actions/runs/${run.id}` && ++reads === (kept && owner === "producer" ? 2 : 1))
        return { ...run, run_attempt: run.run_attempt + 1 };
      return original(path);
    });
    await expect(f.check()).rejects.toThrow(latest);
  });
});

describe("the kept worker's separate producer", () => {
  it.each(invalidRuns)("rejects a producer with wrong %s", async (_, patch, message) => {
    const f = fixture(true); Object.assign(f.producer, patch);
    await expect(f.check()).rejects.toThrow(message);
  });
  it("refuses an old green attempt after a rerun", async () => {
    const f = fixture(true); f.producer.run_attempt++;
    await expect(f.check()).rejects.toThrow(latest);
    expect(f.read).not.toHaveBeenCalledWith("/actions/runs/12/attempts/3");
  });
  it("refuses a failed worker job in place of a skip", async () => {
    const f = fixture(true); f.jobs.at(-1)!.conclusion = "failure";
    await expect(f.check()).rejects.toThrow(latest);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it("requires a qualified worker on a skip", async () => {
    const f = fixture(true); f.hosted.backend.workerQualified = false;
    await expect(f.check()).rejects.toThrow(missing);
  });
  it("matches the kept worker to the producer's receipt", async () => {
    const f = fixture(true); f.hosted.backend.worker!.sha256 = "8".repeat(64);
    await expect(f.check()).rejects.toThrow(missing);
  });
});
