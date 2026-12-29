import { expect, test, vi } from "vitest";
import { runtimeBuildDrainVersion } from "../../apps/control-plane/src/cloud/runtime-build-drain";
import { runtimeReleaseIdentity } from "../../apps/control-plane/src/cloud/runtime-release";
import { PromotionError } from "./contracts";
import { identityPin } from "./runtime-identity";
import { checkRelease, type Readers } from "./may-we-release";

const sha = "a".repeat(40), old = "b".repeat(40), next = "c".repeat(40);
const repo = { full_name: "Withso/zeros" };
const version = "0.1.33";
function identity(channel: "alpha" | "production") {
  const sourceSha = channel === "alpha" ? sha : old;
  const head = channel === "alpha" ? "0002_changes.sql" : "0001_start.sql";
  const release = { version: 1 as const, sha256: sourceSha.padEnd(64, "0"), sourceSha, sourceSha256: "1".repeat(64),
    qualification: { channel: "alpha" as const, runId: "12", runAttempt: 1, completedAt: "2026-12-26T12:00:00Z",
      receiptSha256: "2".repeat(64), deleted: true as const } };
  return { version: 1, ready: true, maintenance: false, channel, sourceSha, runtimeBuildDrainVersion,
    migrations: { head, expectedHead: head, state: "current", manifestSha256: "3".repeat(64) },
    cloud: { enabled: true, state: "healthy", ready: true }, ...runtimeReleaseIdentity({ sha256: release.sha256, release }) };
}
function fixture() {
  const alpha = identity("alpha"), production = identity("production");
  const run = { id: 12, run_attempt: 1, repository: repo, head_repository: repo, head_branch: "main", head_sha: sha,
    name: "Release (alpha)", path: ".github/workflows/release-alpha.yml", event: "push", status: "completed", conclusion: "success" };
  const job = (name: string, steps: string[]) => ({ name: "Alpha publication / Cloud runtime / " + name, run_id: 12,
    run_attempt: 1, head_sha: sha, status: "completed", conclusion: "success", steps: steps.map(name => ({ name, conclusion: "success" })) });
  const preflight = { ...run, id: 13, name: "Preflight", path: ".github/workflows/preflight.yml" };
  const runs = [preflight, { ...run, id: 14, name: "CodeQL", path: ".github/workflows/codeql.yml" }, run];
  const replies: Record<string, unknown> = {
    "/git/ref/heads/main": { object: { sha } },
    "/git/matching-refs/tags/v0.1.33": [],
    "/git/matching-refs/heads/release/0.1.33": [],
    "/pulls?state=open&per_page=100&page=1": [],
    "/actions/runs/12/attempts/1": run,
    "/actions/runs/12/attempts/1/jobs?per_page=100": { total_count: 2, jobs: [
      job("Runtime release transaction", ["Qualify and pin runtime", "Save runtime receipt"]),
      job("Runtime archive build", ["Build exact runtime", "Save runtime archive"]),
    ] },
  };
  for (const row of runs) replies[`/actions/workflows/${row.path.split("/").at(-1)}/runs?head_sha=${sha}&per_page=100`] =
    { total_count: 1, workflow_runs: [row] };
  for (const status of ["waiting", "requested", "pending", "in_progress", "queued"])
    for (const file of ["release-alpha.yml", "release.yml", "release-promote.yml", "runtime-release.yml", "controlled-cutover.yml", "relay-production.yml"])
      replies[`/actions/workflows/${file}/runs?status=${status}&per_page=100`] = { total_count: 0, workflow_runs: [] };

  const receipt = { release: identityPin(alpha).release!, fingerprint: "1".repeat(64) };
  const alphaReceipt = vi.fn(async (_source: string) => receipt);
  const readers: Readers = {
    alphaReceipt,
    pause: vi.fn(async () => {}),
    identity: async channel => channel === "alpha" ? alpha : production,
    github: async path => { if (!(path in replies)) throw Error("sensitive details"); return replies[path]; },
    changes: async before => before === old ? ["apps/control-plane/migrations/0002_changes.sql"] : [],
    ancestor: async () => true,
    commitCount: async () => 14,
  };
  function advance() {
    replies["/git/ref/heads/main"] = { object: { sha: next } };
    replies[`/compare/${sha}...${next}?per_page=1&page=2`] = { status: "ahead", merge_base_commit: { sha }, base_commit: { sha } };
  }
  return { check: () => checkRelease(version, readers), advance, replies, alpha, production, preflight, readers, alphaReceipt };
}

test("reports the exact commit, change counts and a final YES", async () => {
  const report = await fixture().check();
  expect(report.ok, report.text).toBe(true);
  expect(report.text).toMatch(new RegExp(sha));
  expect(report.text).toMatch(/14 commits.*1 database step/);
  expect(report.text).toMatch(/bbbbbbbbbbbb.*aaaaaaaaaaaa/);
  expect(report.text).toMatch(/\nYES$/);
});
test("main can move ahead, even across a server change, without selecting another commit", async () => {
  const f = fixture();
  f.advance();
  const result = await f.check();
  expect(result.text).toMatch(/main.*ahead/);
  expect(result.ok).toBe(true);
  expect(f.alphaReceipt).toHaveBeenCalledExactlyOnceWith(sha);
});
test("the selected Alpha commit still has to belong to main", async () => {
  const f = fixture();
  f.advance();
  f.replies[`/compare/${sha}...${next}?per_page=1&page=2`] = { status: "diverged", merge_base_commit: { sha: old }, base_commit: { sha } };
  expect((await f.check()).text).toMatch(/outside main[\s\S]*\nNO$/);
});
test("reports the program from the commit's receipt even if Alpha now serves another one", async () => {
  const f = fixture();
  f.alpha.worker!.sha256 = "9".repeat(64);
  const result = await f.check();
  expect(result.ok).toBe(true);
  expect(result.text).toMatch(/→ aaaaaaaaaaaa/);
  expect(result.text).not.toContain("999999999999");
  expect(result.text).toMatch(/storage/);
});
test("no receipt means no promotion, even when Alpha runs a qualified program", async () => {
  const f = fixture();
  f.alphaReceipt.mockRejectedValueOnce(Error("sensitive details"));
  const result = await f.check();
  expect(result.text).toMatch(/couldn't be read[\s\S]*\nNO$/);
  expect(result.text).not.toContain("sensitive details");
});
test("the operator sees which proof expired", async () => {
  const f = fixture();
  f.alphaReceipt.mockRejectedValueOnce(new PromotionError("The Alpha build proof expired after 30 days."));
  expect((await f.check()).text).toMatch(/build proof expired after 30 days[\s\S]*\nNO$/);
});
test("a failed rerun of the selected Alpha commit still blocks", async () => {
  const f = fixture();
  const run = f.replies["/actions/runs/12/attempts/1"] as object;
  f.replies[`/actions/workflows/release-alpha.yml/runs?head_sha=${sha}&per_page=100`] = { total_count: 2,
    workflow_runs: [run, { ...run, run_attempt: 2, conclusion: "failure" }] };
  expect((await f.check()).text).toMatch(/Release \(alpha\).*latest attempt \(2\)[\s\S]*\nNO$/);
});
test.each(["failure", "timed_out", "startup_failure", "action_required"])("reports the newest Preflight %s in the first lines", async conclusion => {
  const outcome = conclusion === "failure" ? "failed" : conclusion;
  const f = fixture();
  f.replies[`/actions/workflows/preflight.yml/runs?head_sha=${sha}&per_page=100`] = { total_count: 2,
    workflow_runs: [f.preflight, { ...f.preflight, id: 15, conclusion }] };
  const report = await f.check();
  expect(report.text.split("\n").slice(0, 3).join("\n")).toMatch(new RegExp(`Preflight.*15.*${outcome}.*13`));
  expect(report.text).toMatch(/\nYES$/);
  f.preflight.conclusion = "failure";
  const stopped = await f.check();
  expect(stopped.text.split("\n")[0]).toContain(outcome);
  expect(stopped.text).toMatch(/^The newest Preflight run 15[\s\S]*\nNO$/);
  expect(stopped.text.match(/Preflight/g)).toHaveLength(1);
});
test("unavailable proof fails closed and does not print upstream errors", async () => {
  const f = fixture();
  delete f.replies["/actions/runs/12/attempts/1"];
  const result = await f.check();
  expect(result.text).toMatch(/couldn't be read[\s\S]*\nNO$/);
  expect(result.text).not.toMatch(/sensitive details/);
});
test("an exact tag blocks even if it points to this commit", async () => {
  const f = fixture();
  f.replies["/git/matching-refs/tags/v0.1.33"] = [{ ref: "refs/tags/v0.1.33", object: { sha } }];
  expect((await f.check()).text).toMatch(/v0\.1\.33.*exists[\s\S]*\nNO$/);
});
test("the release branch must match but a longer name is irrelevant", async () => {
  const f = fixture();
  const branch = { ref: "refs/heads/release/0.1.33", object: { sha } };
  f.replies["/git/matching-refs/heads/release/0.1.33"] = [branch];
  f.replies["/git/matching-refs/tags/v0.1.33"] = [{ ref: "refs/tags/v0.1.330", object: { sha } }];
  expect((await f.check()).ok).toBe(true);
  branch.object.sha = old;
  expect((await f.check()).ok).toBe(false);
});
test("reads only the six release workflows in all five active states", async () => {
  const f = fixture(), seen: string[] = [];
  const read = f.readers.github;
  f.readers.github = async path => {
    if (path.includes("runs?status=")) seen.push(path);
    return read(path);
  };
  await f.check();
  expect(seen.sort()).toEqual(Object.keys(f.replies).filter(path => path.includes("runs?status=")).sort());
});
test("a changing queue that agrees on the second read allows release", async () => {
  const f = fixture(), read = f.readers.github;
  let calls = 0;
  f.readers.github = async path => {
    if (path === "/actions/workflows/release.yml/runs?status=queued&per_page=100" && ++calls === 1)
      return { total_count: 1, workflow_runs: [] };
    return read(path);
  };
  expect((await f.check()).ok).toBe(true);
  expect(calls).toBe(2);
  expect(f.readers.pause).toHaveBeenCalledOnce();
});
test("a queue that disagrees three times stays unreadable", async () => {
  const f = fixture(), read = f.readers.github;
  let calls = 0;
  f.readers.github = async path => {
    if (path === "/actions/workflows/release.yml/runs?status=queued&per_page=100")
      return { total_count: ++calls, workflow_runs: [] };
    return read(path);
  };
  expect((await f.check()).text).toMatch(/The queued workflows couldn't be read\.[\s\S]*\nNO$/);
  expect(calls).toBe(3);
  expect(f.readers.pause).toHaveBeenCalledTimes(2);
});
test("an incomplete status page and a waiting release both fail closed", async () => {
  const f = fixture();
  const pending = { total_count: 1, workflow_runs: [{ id: 9, path: ".github/workflows/release-promote.yml", status: "waiting" }] };
  f.replies["/actions/workflows/release-promote.yml/runs?status=waiting&per_page=100"] = pending;
  expect((await f.check()).text).toMatch(/release-promote.yml[\s\S]*\nNO$/);
  pending.workflow_runs = [];
  expect((await f.check()).text).toMatch(/couldn't be read[\s\S]*\nNO$/);
});
test("open auto-merges are informational and do not require reading unrelated diffs", async () => {
  const f = fixture();
  f.replies["/pulls?state=open&per_page=100&page=1"] = [{ number: 42, auto_merge: {} }];
  expect((await f.check()).text).toMatch(/github.com\/Withso\/zeros\/pull\/42[\s\S]*\nYES$/);
});
test("a compatible Production pin is kept without reading another receipt", async () => {
  const f = fixture();
  f.readers.changes = async () => [];
  const result = await f.check();
  expect(result.text).toMatch(/already[\s\S]*bbbbbbbbbbbb.*bbbbbbbbbbbb[\s\S]*\nYES$/);
  expect(f.alphaReceipt).not.toHaveBeenCalled();
});
test("a wrong migration head, maintenance and a disabled Cloud all block", async () => {
  const f = fixture();
  f.alpha.migrations.expectedHead = "0003_future.sql";
  expect((await f.check()).ok).toBe(false);
  f.alpha.migrations.expectedHead = f.alpha.migrations.head;
  f.alpha.cloud.enabled = false;
  expect((await f.check()).ok).toBe(false);
  f.alpha.cloud.enabled = true;
  f.production.maintenance = true;
  expect((await f.check()).ok).toBe(false);
});
test("an Alpha rollout during the check leaves the original commit selected", async () => {
  const f = fixture();
  let reads = 0;
  f.readers.identity = async channel => channel === "production" ? f.production :
    ++reads === 1 ? f.alpha : { ...f.alpha, sourceSha: next };
  f.advance();
  const result = await f.check();
  expect(result.text).toContain(next);
  expect(result.ok).toBe(true);
  expect(f.alphaReceipt).toHaveBeenCalledExactlyOnceWith(sha);
});
test("a Production change prevents a stale YES", async () => {
  const f = fixture();
  let reads = 0;
  f.readers.identity = async channel => channel === "alpha" ? f.alpha :
    ++reads === 1 ? f.production : { ...f.production, sourceSha: next };
  expect((await f.check()).text).toMatch(/changed during the check[\s\S]*\nNO$/);
});
test("a second, waiting Alpha release outside this commit is informational", async () => {
  const f = fixture();
  f.replies["/actions/workflows/release-alpha.yml/runs?status=pending&per_page=100"] = { total_count: 1,
    workflow_runs: [{ id: 16, path: ".github/workflows/release-alpha.yml", status: "pending", head_sha: next }] };
  expect((await f.check()).text).toMatch(/release-alpha.yml.*16[\s\S]*\nYES$/);
});
test("Production must be on another commit with no later database step", async () => {
  const f = fixture();
  f.production.sourceSha = sha;
  expect((await f.check()).text).toMatch(/already serves[\s\S]*\nNO$/);
  f.production.sourceSha = old;
  f.production.migrations.head = f.production.migrations.expectedHead = "0003_new.sql";
  expect((await f.check()).text).toMatch(/database is ahead[\s\S]*\nNO$/);
});
