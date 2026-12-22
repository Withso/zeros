import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitCases } from "../internal-release/c-git.mjs";
import { journeyTrace, phases, report } from "../internal-release/c-checks.mjs";

it("admits only completed checks, never raw diagnostic values or a missing SSH verdict", () => {
  const observed = Object.fromEntries(phases.map((key: string) => [key, true]));
  const pass = { ...observed, ssh: true };
  expect(report("linux", pass, true, true).ok).toBe(true);
  expect(report("linux", observed, true, true).ok).toBe(false);
  const without = report("win32", { ...observed, ssh: "not available" }, true, true);
  expect(without).toMatchObject({ ok: true, ssh: "not available" });
  for (const phase of phases) {
    const summary = report("darwin", { ...pass, [phase]: "private", detail: "private" }, true, true);
    expect(summary.ok).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("private");
  }
  expect(report("linux", pass, true, false).ok).toBe(false);
  expect(report("linux", pass, false, true).ok).toBe(false);
});

it("reports a failed SSH clone before file checks with only its known code and assertion location", () => {
  const failure = { step: "ssh-clone", operation: "repository.prepare", reason: "repository-credentials-required",
    file: "c-ssh.mjs", line: 73 };
  const failed = report("win32", { publication: true, failure: { ...failure, detail: "private" } }, false, true);
  expect(failed).toMatchObject({ ok: false, failure });
  expect(JSON.stringify(failed)).not.toContain("private");
  const secret = "private";
  const forged = report("win32", { failure: { step: secret, operation: secret, reason: secret, file: secret, line: secret } }, false, true);
  expect(JSON.stringify(forged)).not.toContain(secret);
});

it("tracks the actual call, clears previous refusals and keeps only an assertion's fixture line", async () => {
  const trace = journeyTrace();
  trace.step("ssh-clone");
  const peer = trace.watch({ operate: async () => ({ ok: false, reason: "failed",
    error: { code: "repository-ssh-host-unknown", message: "private" } }), read: async () => ({ ok: true }) });
  const error = { stack: "Error: private\n    at result (C:\\secret\\tool.ts:25:6)\n    at cloneOverSsh (C:\\secret\\scripts\\internal-release\\c-ssh.mjs:68:3)" };
  await peer.operate("repository.prepare");
  expect(trace.failure(error)).toEqual({ step: "ssh-clone", operation: "repository.prepare",
    reason: "repository-ssh-host-unknown", file: "c-ssh.mjs", line: 68 });
  trace.step("files");
  await peer.read("git.status");
  expect(trace.failure({ stack: "at /private/other.ts:1:1" })).toEqual({ step: "files", operation: "git.status" });
});

it("keeps a reconnect refusal even when the peer unwraps it before returning", async () => {
  const trace = journeyTrace();
  trace.step("reconnect");
  const peer = trace.watch({ connect: async () => { throw Error("Host refused request: device-not-listed"); } });
  expect(await peer.connect().catch(trace.failure)).toMatchObject({ step: "reconnect", operation: "connect", reason: "device-not-listed" });
  expect(trace.failure(Error("Host refused request: private"))).not.toHaveProperty("reason");
});

it("points at the failed Git assertion in the source file", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "zeros-diagnostic-"));
  try {
    const trace = journeyTrace();
    trace.step("files");
    const first = trace.watch({ operate: async () => ({ ok: false, reason: "binding-changed" }) });
    const unexpected = () => { throw Error("Expected the stale discard assertion first"); };
    const failure = await gitCases({ cwd, first, read: async () => ({}), git: () => "", host: {}, dest: {},
      change: unexpected, mark: unexpected }, unexpected).catch(trace.failure);
    if (!failure) throw Error("Missing Git failure");
    expect(failure).toMatchObject({ step: "files", operation: "git.discard", reason: "binding-changed", file: "c-git.mjs" });
    const source = readFileSync(new URL("../internal-release/c-git.mjs", import.meta.url), "utf8");
    expect(source.split("\n")[failure.line - 1]).toContain("expect(await first.operate(");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
