import { writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as receiptReader from "./runtime-receipt";
import { runtimeGithub } from "./runtime-github";
import type { RuntimeReleaseConfig } from "./runtime-contracts";

function fixture(channel: "alpha" | "production" = "alpha") {
  const config: RuntimeReleaseConfig = { channel, action: channel === "alpha" ? "publish" : "promote", repository: "example/project", workflowSha: "1".repeat(40),
    branch: channel === "alpha" ? "main" : "release/1.2.3", runId: "123", runAttempt: 2, sourceSha: "2".repeat(40),
    expectedCpSha: "3".repeat(40), expectedRuntimeSha256: "a".repeat(64) };
  const run = { id: 123, run_attempt: 2, head_sha: config.workflowSha, head_branch: config.branch, path: ".github/workflows/runtime-release.yml", event: "workflow_dispatch",
    repository: { full_name: config.repository }, head_repository: { full_name: config.repository }, status: "in_progress" };
  const artifact = { name: "runtime-release-123-2", expired: false, workflow_run: { head_sha: config.workflowSha } };
  const state = { head: config.workflowSha, dirty: false, moved: false, ancestor: true, ci: "success", ciBranch: "main", earlierGreen: false, changedTree: false, symlink: false, oversize: false, approval: true, approvalAttempt: 2, approvalName: "Approve runtime promotion", approvalStep: "Record runtime approval" };
  const seen: string[] = [];
  const command = vi.fn(async (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    if (file === "git") {
      if (args[0] === "status") return state.dirty ? " M tracked.ts\n" : "";
      if (args[1] === "HEAD") return state.head;
      return state.changedTree && args[1].startsWith("4") ? "b".repeat(40) : "a".repeat(40);
    }
    expect(file).toBe("gh"); expect(args).not.toContain("synthetic-token"); expect(options?.env?.GH_TOKEN).toBe("synthetic-token");
    expect(options?.env).not.toHaveProperty("RAILWAY_DEPLOY_TOKEN");
    const directory = args[args.indexOf("--dir") + 1];
    const filename = args[args.indexOf("--name") + 1].startsWith("runtime-archive-") ? "runtime-build.json" : "runtime-qualification.json";
    if (state.symlink) { await writeFile(join(directory, "other.json"), "{}"); await symlink("other.json", join(directory, filename)); }
    else await writeFile(join(directory, filename), state.oversize ? " ".repeat(33 * 1024) : '{"bounded":true}');
    return "";
  });
  const client = runtimeGithub(config, { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: "synthetic-token", RAILWAY_DEPLOY_TOKEN: "synthetic-other-secret" }, { command,
    fetch: async input => {
      const url = String(input); seen.push(url);
      if (url.includes("/compare/")) {
        const source = url.match(/compare\/([a-f0-9]{40})/i)![1];
        return Response.json({ status: state.ancestor ? "ahead" : "diverged", merge_base_commit: { sha: source } });
      }
      if (url.includes("/actions/workflows/")) {
        const file = url.includes("preflight") ? "preflight.yml" : "codeql.yml";
        const latest = { id: 122, run_attempt: 1, name: file === "preflight.yml" ? "Preflight" : "CodeQL",
          path: `.github/workflows/${file}`, head_sha: new URL(url).searchParams.get("head_sha"), head_branch: state.ciBranch, status: "completed", conclusion: state.ci, event: "push",
          repository: { full_name: config.repository }, head_repository: { full_name: config.repository } };
        const rows = state.earlierGreen ? [latest, { ...latest, id: 121, conclusion: "success" }] : [latest];
        return Response.json({ total_count: rows.length, workflow_runs: rows });
      }
      if (url.includes("/artifacts?")) return Response.json({ total_count: 1, artifacts: [artifact] });
      if (url.includes("/jobs?")) return Response.json({ total_count: 1, jobs: [{ run_id: 123, run_attempt: state.approvalAttempt, head_sha: config.workflowSha,
        name: state.approvalName, status: "completed", conclusion: state.approval ? "success" : "failure",
        steps: [{ name: state.approvalStep, status: "completed", conclusion: "success" }] }] });
      if (url.includes("/commits/")) return Response.json({ sha: state.moved ? "9".repeat(40) : config.workflowSha });
      return Response.json(run);
    } });
  return { config, run, artifact, state, seen, command, client };
}

describe("runtime release source and workflow provenance", () => {
  it("rechecks the bound receipt instead of live Alpha before automatic staging", async () => {
    const digest = "d".repeat(64), fingerprint = "f".repeat(64);
    const config = { ...fixture("production").config, workflowFile: "release.yml" as const,
      alphaRunId: "123", alphaRunAttempt: 2 };
    const fetch = vi.fn(async () => { throw new Error("live Alpha moved"); });
    const evidence = { fingerprint, release: { sha256: digest, qualification: { runId: "123", runAttempt: 2 } } };
    const reader = vi.spyOn(receiptReader, "readAlphaReceipt").mockResolvedValue(evidence as never);
    try {
      const check = runtimeGithub(config, { RUNTIME_ALPHA_RECEIPT: fingerprint }, { fetch }).alphaCurrent;
      await expect(check(digest)).resolves.toBeUndefined();
      expect(reader).toHaveBeenCalledWith(expect.objectContaining({ sourceSha: config.expectedCpSha }));
      expect(fetch).not.toHaveBeenCalled();
      await expect(check("e".repeat(64))).rejects.toThrow(/changed/);
      evidence.release.qualification.runId = "124";
      await expect(check(digest)).rejects.toThrow(/attempt/);
      evidence.release.qualification.runId = "123";
      evidence.release.qualification.runAttempt++;
      await expect(check(digest)).rejects.toThrow(/attempt/);
      await expect(runtimeGithub(config, {}, { fetch }).alphaCurrent(digest)).rejects.toThrow(/receipt/);
    } finally { reader.mockRestore(); }
  });
  it.each([
    ["alpha", "release-alpha.yml", "push"], ["production", "release.yml", "workflow_dispatch"],
  ] as const)("authenticates the %s automatic caller and its approval", async (channel, file, event) => {
    const f = fixture(channel); Object.assign(f.config, { workflowFile: file });
    f.run.path = `.github/workflows/${file}`; f.run.event = event;
    Object.assign(f.state, { approvalName: "Cloud runtime / Approve runtime promotion" });
    await expect(f.client.source()).resolves.toBeUndefined();
    f.run.path = ".github/workflows/runtime-release.yml";
    await expect(f.client.source()).rejects.toThrow();
  });
  it.each([
    ["Approve Production release", "Record the approved candidate"], ["Cloud runtime / Approve runtime promotion", "Record the approved candidate"],
    ["Approve Production release", "Record runtime approval"], ["Approve runtime promotion", "Record runtime approval"],
  ])("refuses anything but the runtime's own approval for the automatic Production caller: %s / %s", async (name, step) => {
    const f = fixture("production"); Object.assign(f.config, { workflowFile: "release.yml" });
    f.run.path = ".github/workflows/release.yml"; Object.assign(f.state, { approvalName: name, approvalStep: step });
    await expect(f.client.source()).rejects.toThrow(/approval/);
  });
  it("refuses the runtime's approval from another attempt or a failed one", async () => {
    for (const patch of [{ approvalAttempt: 1 }, { approval: false }]) {
      const f = fixture("production"); Object.assign(f.config, { workflowFile: "release.yml" });
      f.run.path = ".github/workflows/release.yml";
      Object.assign(f.state, { approvalName: "Cloud runtime / Approve runtime promotion" }, patch);
      await expect(f.client.source()).rejects.toThrow(/approval/);
    }
  });
  it.each([["Approve Production release", "Record the approved candidate"], ["Other / Approve runtime promotion", "Record runtime approval"]])(
    "keeps the manual runtime release's own protected approval: refuses %s", async (name, step) => {
      const f = fixture("production"); Object.assign(f.state, { approvalName: name, approvalStep: step });
      await expect(f.client.source()).rejects.toThrow(/approval/);
    });
  it("checks the clean controller, exact dispatched attempt, and both exact main-source CI histories", async () => {
    const f = fixture(); await f.client.source();
    expect(f.seen.filter(u => u.includes("/compare/"))).toHaveLength(2);
    expect(f.seen.filter(u => u.includes("/actions/workflows/"))).toHaveLength(4);
  });
  it.each(["head", "dirty", "ancestor", "ci"] as const)("refuses invalid %s before release authority", async field => {
    const f = fixture();
    if (field === "head") f.state.head = "9".repeat(40);
    if (field === "dirty") f.state.dirty = true;
    if (field === "ancestor") f.state.ancestor = false;
    if (field === "ci") f.state.ci = "failure";
    await expect(f.client.source()).rejects.toThrow();
  });
  it.each([{ run_attempt: 1 }, { head_sha: "9".repeat(40) }, { event: "pull_request" }, { path: ".github/workflows/other.yml" },
    { head_repository: { full_name: "foreign/repo" } }])("refuses another workflow authority (%j)", async patch => {
    const f = fixture(); Object.assign(f.run, patch); await expect(f.client.source()).rejects.toThrow();
  });
  it("requires a protected release branch to remain at the dispatched source", async () => {
    const f = fixture("production"); await f.client.source(); f.state.moved = true; await expect(f.client.source()).rejects.toThrow(/moved/);
  });
  it.each(["failure", "old-attempt"])("refuses %s approval evidence for promotion", async change => {
    const f = fixture("production");
    if (change === "failure") f.state.approval = false;
    else f.state.approvalAttempt = 1;
    await expect(f.client.source()).rejects.toThrow(/approval job/);
  });
  it("refuses earlier green checks in a standalone runtime promotion", async () => {
    const f = fixture("production");
    f.config.workflowFile = "runtime-release.yml";
    Object.assign(f.state, { ci: "failure", earlierGreen: true });
    await expect(f.client.source()).rejects.toThrow(/Preflight/);
    await expect(f.client.mainSource(f.config.workflowSha)).rejects.toThrow(/Preflight/);
    f.config.workflowFile = "release.yml";
    f.run.path = ".github/workflows/release.yml";
    f.state.approvalName = "Cloud runtime / Approve runtime promotion";
    await expect(f.client.source()).resolves.toBeUndefined();
    await expect(f.client.mainSource(f.config.workflowSha)).resolves.toBeUndefined();
  });
  it("requires main or this release branch at both Production source checks", async () => {
    const f = fixture("production");
    Object.assign(f.config, { workflowFile: "release.yml" });
    f.run.path = ".github/workflows/release.yml";
    f.state.approvalName = "Cloud runtime / Approve runtime promotion";
    f.state.ciBranch = "release/9.9.9";
    await expect(f.client.source()).rejects.toThrow(/Preflight/);
    await expect(f.client.mainSource(f.config.workflowSha)).rejects.toThrow(/Preflight/);
    f.state.ciBranch = f.config.branch;
    await expect(f.client.source()).resolves.toBeUndefined();
    await expect(f.client.mainSource(f.config.workflowSha)).resolves.toBeUndefined();
  });
  it("compares both the complete control-plane and protocol trees", async () => {
    const f = fixture(); expect(await f.client.sameControlPlane("3".repeat(40), "4".repeat(40))).toBe(true);
    expect(f.command.mock.calls.map(c => c[1][1]).slice(-4)).toEqual([`${"3".repeat(40)}:apps/control-plane`, `${"4".repeat(40)}:apps/control-plane`, `${"3".repeat(40)}:packages/protocol`, `${"4".repeat(40)}:packages/protocol`]);
    f.state.changedTree = true; expect(await f.client.sameControlPlane("3".repeat(40), "4".repeat(40))).toBe(false);
  });
  it("downloads only the exact attempt's bounded regular qualification file", async () => {
    const f = fixture(); expect(await f.client.artifact("123", 2)).toEqual({ bounded: true });
    const call = f.command.mock.calls.find(c => c[0] === "gh")!; expect(call[1]).toContain("runtime-release-123-2");
  });
  it("downloads the publication attempt's separate bounded build metadata", async () => {
    const f = fixture(); f.artifact.name = "runtime-archive-123-2";
    expect(await f.client.buildArtifact("123", 2)).toEqual({ bounded: true });
    const call = f.command.mock.calls.find(c => c[0] === "gh")!; expect(call[1]).toContain("runtime-archive-123-2");
  });
  it.each(["expired", "other-name", "symlink", "oversize"])("refuses %s artifact evidence", async mode => {
    const f = fixture();
    if (mode === "expired") f.artifact.expired = true;
    if (mode === "other-name") f.artifact.name = "runtime-release-123-1";
    if (mode === "symlink") f.state.symlink = true;
    if (mode === "oversize") f.state.oversize = true;
    await expect(f.client.artifact("123", 2)).rejects.toThrow();
  });
  it.each(["expired", "other-name", "symlink", "oversize"])("refuses %s build-artifact evidence", async mode => {
    const f = fixture(); f.artifact.name = mode === "other-name" ? "runtime-archive-123-1" : "runtime-archive-123-2";
    if (mode === "expired") f.artifact.expired = true;
    if (mode === "symlink") f.state.symlink = true;
    if (mode === "oversize") f.state.oversize = true;
    await expect(f.client.buildArtifact("123", 2)).rejects.toThrow();
  });
});
