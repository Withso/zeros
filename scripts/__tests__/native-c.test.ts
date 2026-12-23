import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitProbeEnvironment, protectClientKey } from "../internal-release/c-ssh.mjs";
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

it.each(["terminal-job", "terminal-close"])("identifies %s failures without reporting the job's identity", step => {
  const failure = { step, operation: "PTY_KILL", pid: 1234, name: "private" };
  const summary = report("win32", { failures: [failure] }, true, true);
  expect(summary.checks.terminal).toBe(false);
  expect(summary.failure).toEqual({ step, operation: "PTY_KILL" });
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
    const failure = await gitCases({ cwd, first, trace, read: async () => ({}), git: () => "", host: {}, dest: {},
      change: unexpected, mark: unexpected }, unexpected).catch(trace.failure);
    if (!failure) throw Error("Missing Git failure");
    expect(failure).toMatchObject({ step: "files", operation: "git.discard", reason: "binding-changed", file: "c-git.mjs" });
    const source = readFileSync(new URL("../internal-release/c-git.mjs", import.meta.url), "utf8");
    expect(source.split("\n")[failure.line - 1]).toContain("expect(await first.operate(");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("keeps the SSH command refusal separate and continues to the next check", async () => {
  const trace = journeyTrace();
  trace.step("ssh-select");
  const failure = await trace.ssh(async () => {
    throw { status: 1, stderr: "zeros host: Choose a private SSH key file owned by this account, or its public file for an agent.\r\n",
      stack: "Error: private\n    at execute (C:\\private\\scripts\\internal-release\\shared-release.mjs:23:5)\n    at cloneOverSsh (C:\\private\\scripts\\internal-release\\c-ssh.mjs:64:3)" };
  });
  expect(failure).toEqual({ step: "ssh-select", operation: "clone-key.set", reason: "clone-key-refused",
    exitCode: 1, file: "c-ssh.mjs", line: 64 });
  trace.step("files");
  const passed = Object.fromEntries(phases.map((key: string) => [key, true]));
  const observed = { ...passed, ssh: false, sshFailure: failure };
  const only = report("win32", observed, true, true);
  expect(only).toMatchObject({ ok: false, ssh: false, sshFailure: failure, checks: { files: true, restart: true } });
  expect(only).not.toHaveProperty("failure");
  const both = report("win32", { ...observed, files: false, failure: trace.failure(Error()) }, false, true);
  expect(both).toMatchObject({ ok: false, failure: { step: "files" }, sshFailure: failure });
  expect(JSON.stringify(both)).not.toContain("private");
});

it("never reports arbitrary command output or a planted exit code", async () => {
  const trace = journeyTrace();
  trace.step("ssh-grant");
  const sshFailure = await trace.ssh(async () => { throw { status: 7, stderr: "private" }; });
  expect(sshFailure).toEqual({ step: "ssh-grant", operation: "preparation.allow", exitCode: 7, reason: "command-failed" });
  const observed = { sshFailure: { ...sshFailure, reason: "private", operation: "private", exitCode: "private" } };
  expect(JSON.stringify(report("linux", observed, false, false))).not.toContain("private");
});

it("never changes permissions on a key with another name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zeros-client-"));
  try {
    const file = join(dir, "client");
    writeFileSync(file, "fixture");
    linkSync(file, join(dir, "another"));
    await expect(protectClientKey(dir)).rejects.toThrow("Unexpected client file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("reports a live controller disconnect separately from a host exit", async () => {
  const trace = journeyTrace();
  trace.step("ssh-grant");
  const diagnostic = await trace.ssh(async () => { throw { code: 2 }; });
  const check = (hostAlive: boolean, hostExitCode: number | null, reconnected: boolean) => {
    const sshFailure = { ...diagnostic, hostAlive, hostExitCode, reconnected, private: "hidden" };
    return report("win32", { sshFailure }, false, true).sshFailure;
  };
  expect(check(true, null, true)).toMatchObject({ step: "ssh-grant", exitCode: 2, hostAlive: true, hostExitCode: null, reconnected: true });
  expect(check(false, 7, false)).toMatchObject({ hostAlive: false, hostExitCode: 7, reconnected: false });
  expect(JSON.stringify(check(false, 7, false))).not.toContain("hidden");
});

it("distinguishes an allowed command with a wrong effect from a refused answer and keeps the first failure", async () => {
  const trace = journeyTrace();
  const request = { expiresAt: Date.now() + 60_000, requestId: "private" };
  const peer = trace.watch({ answer: async () => ({ ok: true, result: { answered: true } }) });
  const failures = [];
  const first = await trace.attempt("rebase", async () => {
    trace.command("resolve-conflict");
    await peer.answer(request);
    trace.effect("git-failed");
    throw Error("private");
  });
  failures.push(first);
  const later = await trace.attempt("agentBranch", async () => {
    trace.command("create-branch");
    await trace.watch({ answer: async () => ({ ok: false, reason: "expired" }) }).answer({ ...request, expiresAt: 1 });
    throw Error("private");
  });
  failures.push(later);
  let continued = false;
  await trace.attempt("paging", async () => { continued = true; });
  expect(continued).toBe(true);
  const summary = report("win32", { failures, paging: true, restart: true, ssh: true }, true, true);
  expect(summary).toMatchObject({ ok: false, failure: { step: "rebase", command: "resolve-conflict", expired: false,
    answered: true, alreadyAnswered: false, effect: "git-failed" }, failures: [first, {
    step: "agentBranch", command: "create-branch", reason: "expired", expired: true, answered: false,
  }] });
  expect(JSON.stringify(summary)).not.toContain("private");
});

it("keeps only fixed shell and SSH outcomes, including tool and client exits", () => {
  const trace = journeyTrace();
  trace.step("rebase");
  trace.tool([{ type: "text", text: "bash: C:/private/check.cmd: command not found\n<metadata>exit_code: 127</metadata>" }]);
  expect(trace.failure()).toEqual({ step: "rebase", tool: "not-found", toolExit: 127 });
  trace.tool("The user rejected permission to execute C:/private/name");
  expect(trace.failure()).toEqual({ step: "rebase", tool: "refused" });
  trace.tool("fixture-started\nCommand exited with code 1");
  expect(trace.failure()).toEqual({ step: "rebase", tool: "entered", toolExit: 1 });
  trace.step("ssh-unknown");
  trace.sshProbe("255", "No ED25519 host key is known for [private] and you have requested strict checking.");
  expect(trace.failure()).toEqual({ step: "ssh-unknown", sshProbe: "unknown-host" });
  trace.sshProbe(255, "Bad permissions. Try removing permissions for user: private");
  expect(trace.failure()).toEqual({ step: "ssh-unknown", sshProbe: "permissions", sshExit: 255 });
  const untrusted = { step: "agentBranch", tool: "secret", toolExit: "private", sshExit: -1, sshProbe: "private" };
  expect(report("win32", { failures: [untrusted] }, false, true).failure).toEqual({ step: "agentBranch" });
});

it("reports which SSH client Git chose and where it failed without returning Git trace text", () => {
  const trace = journeyTrace();
  trace.step("ssh-unknown");
  trace.gitProbe(128, "trace: run_command: 'C:/Windows/System32/OpenSSH/ssh.exe' -p 2010 private@127.0.0.1\n" +
    "No ED25519 host key is known for [127.0.0.1] and you have requested strict checking.\nHost key verification failed.");
  expect(trace.failure()).toEqual({ step: "ssh-unknown", gitProbe: "unknown-host", gitExit: 128, systemSsh: true });
  trace.gitProbe(128, "fatal: cannot run C:/private/ssh.exe: No such file or directory");
  expect(trace.failure()).toEqual({ step: "ssh-unknown", gitProbe: "spawn", gitExit: 128, systemSsh: false });
  const injected = { step: "ssh-unknown", systemSsh: "secret", gitExit: -1, gitProbe: "private" };
  expect(report("linux", { sshFailure: injected }, false, false).sshFailure).toEqual({ step: "ssh-unknown" });
});


it("reaches Git when Windows supplied the shell environment in upper case", () => {
  const profile = join(tmpdir(), "host");
  const env = { SYSTEMROOT: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PROGRAMDATA: "C:\\ProgramData",
    PROGRAMFILES: "D:\\Program Files", UNRELATED: "secret" };
  const probe = gitProbeEnvironment({ profile, env }, "C:\\Windows\\System32\\OpenSSH\\ssh.exe", ["-p", "22", "user", "command"]);
  expect(probe.git).toBe("D:\\Program Files\\Git\\cmd\\git.exe");
  expect(probe.ProgramData).toBe(env.PROGRAMDATA);
  expect(probe.env).toMatchObject({ SystemRoot: env.SYSTEMROOT, ComSpec: env.COMSPEC,
    PATH: "D:\\Program Files\\Git\\cmd;C:\\Windows\\System32" });
  expect(probe.env).not.toHaveProperty("UNRELATED");
});
