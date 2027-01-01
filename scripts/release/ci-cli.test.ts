import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const mocked = vi.hoisted(() => ({
  source: { channel: "production", sourceSha: "a".repeat(40), repository: "Withso/zeros", branch: "release/0.1.20" },
  command: vi.fn(), assertRequiredChecks: vi.fn(), assertCurrent: vi.fn(), alphaRanFirst: vi.fn(), requiredChecks: vi.fn(), waitForRequiredCI: vi.fn(),
  automaticAlpha: vi.fn(), alphaBarrierUnmutated: vi.fn(), requiredWorkflows: vi.fn(),
}));
vi.mock("./github", () => ({ githubClient: () => mocked }));
vi.mock("./ci", () => ({ waitForRequiredCI: mocked.waitForRequiredCI }));
vi.mock("./contracts", async importOriginal => ({
  ...await importOriginal<typeof import("./contracts")>(), releaseSource: () => mocked.source,
}));
vi.mock("./io", async importOriginal => ({
  ...await importOriginal<typeof import("./io")>(), command: mocked.command,
}));
vi.mock("./alpha-first", () => ({ alphaIdentity: () => async () => ({}), requireAlphaRanFirst: mocked.alphaRanFirst }));
vi.mock("./source", async importOriginal => ({
  ...await importOriginal<typeof import("./source")>(), migrationManifest: async () => ({ head: "0254_last.sql", sha256: "c".repeat(64) }),
}));

const originalArgv = process.argv, originalExitCode = process.exitCode;
const originalDirectory = process.cwd();
const directories: string[] = [];
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  process.argv = ["node", "ci-cli.ts", "--verify"];
  process.exitCode = undefined;
  mocked.source.channel = "production";
  mocked.source.branch = "release/0.1.20";
  mocked.command.mockResolvedValue(mocked.source.sourceSha);
  mocked.assertRequiredChecks.mockResolvedValue(undefined);
  mocked.assertCurrent.mockResolvedValue(undefined);
  mocked.alphaRanFirst.mockResolvedValue("0260_alpha_head.sql");
  mocked.requiredChecks.mockResolvedValue(["Preflight", "CodeQL"].map(workflow => ({ workflow, runId: 100, attempt: 1, succeeded: true })));
  mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown>) => read());
  mocked.automaticAlpha.mockResolvedValue(false);
  mocked.alphaBarrierUnmutated.mockResolvedValue(true);
  mocked.requiredWorkflows.mockResolvedValue([{ file: "preflight.yml", name: "Preflight" }, { file: "codeql.yml", name: "CodeQL" }]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  process.chdir(originalDirectory);
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function automaticBarrier(flag = "enabled") {
  mocked.source.channel = "alpha";
  mocked.source.branch = "main";
  mocked.automaticAlpha.mockResolvedValue(true);
  process.argv[2] = "--wait";
  vi.stubEnv("GITHUB_JOB", "ci");
  vi.stubEnv("GITHUB_WORKFLOW_REF", `${mocked.source.repository}/.github/workflows/release-alpha.yml@refs/heads/main`);
  vi.stubEnv("ZEROS_ALPHA_CI_FAST_PATH", flag);
  if (flag === "enabled") mocked.requiredWorkflows.mockResolvedValue([{ file: "preflight.yml", name: "Preflight" }]);
  const directory = await mkdtemp(path.join(os.tmpdir(), "alpha-ci-output-"));
  directories.push(directory);
  const output = path.join(directory, "output");
  vi.stubEnv("GITHUB_OUTPUT", output);
  return output;
}

describe("exact-source CI CLI mutation authority", () => {
  it("warns once at the first observation of a red latest run", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.argv[2] = "--wait";
    mocked.requiredChecks.mockResolvedValue([{ workflow: "Preflight", succeeded: true, warning: "Preflight run 3 failed." }]);
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown>) => { await read(); await read(); });
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(warn).toHaveBeenCalledExactlyOnceWith("::warning::Preflight run 3 failed.");
    expect(warn.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(console.log).mock.invocationCallOrder[0]);
  });
  it("rechecks freshness on every CI wait iteration instead of occupying the channel lock for a superseded SHA", async () => {
    process.argv[2] = "--wait";
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown>) => { await read(); await read(); });
    mocked.assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("superseded candidate"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(mocked.requiredChecks).toHaveBeenCalledOnce();
    expect(mocked.assertCurrent).toHaveBeenCalledTimes(2);
    expect(console.log).not.toHaveBeenCalled();
  });
  it("binds both the beginning and completion of a successful wait to the same current branch SHA", async () => {
    process.argv[2] = "--wait";
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(mocked.assertCurrent).toHaveBeenCalledTimes(2);
    expect(mocked.assertCurrent.mock.invocationCallOrder[0]).toBeLessThan(mocked.requiredChecks.mock.invocationCallOrder[0]);
    expect(mocked.assertCurrent.mock.invocationCallOrder[1]).toBeGreaterThan(mocked.requiredChecks.mock.invocationCallOrder[0]);
  });
  it("rechecks branch freshness after successful exact-SHA checks before authorizing Apple submission", async () => {
    await import("./ci-cli");
    await vi.waitFor(() => expect(mocked.assertCurrent).toHaveBeenCalledOnce());
    expect(mocked.assertCurrent.mock.invocationCallOrder[0]).toBeGreaterThan(mocked.assertRequiredChecks.mock.invocationCallOrder[0]);
    expect(console.log).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalled();
  });
  it("refuses a superseded source even with successful checks and hides private diagnostics", async () => {
    mocked.assertCurrent.mockRejectedValue(new Error("private-provider-diagnostic"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("Required CI proof failed; provider and feed mutation refused.");
  });
  it("does not authorize a source when its required checks failed", async () => {
    mocked.assertRequiredChecks.mockRejectedValue(new Error("untrusted CI result"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(mocked.assertCurrent).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
  it("requires Alpha to have run this release's migrations before a Production Apple submission with hosted promotion enabled", async () => {
    process.argv.push("--alpha-first");
    vi.stubEnv("ZEROS_HOSTED_PROMOTION", "enabled");
    await import("./ci-cli");
    await vi.waitFor(() => expect(mocked.alphaRanFirst).toHaveBeenCalledOnce());
    expect(mocked.alphaRanFirst.mock.calls[0]![0]).toEqual(["0254_last.sql"]);
    expect(mocked.alphaRanFirst.mock.invocationCallOrder[0]).toBeGreaterThan(mocked.assertCurrent.mock.invocationCallOrder[0]);
    expect(console.log).toHaveBeenCalledOnce();
  });
  it("does not authorize Apple submission when Alpha has not run them", async () => {
    process.argv.push("--alpha-first");
    vi.stubEnv("ZEROS_HOSTED_PROMOTION", "enabled");
    mocked.alphaRanFirst.mockRejectedValue(new Error("private-alpha-diagnostic"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(console.log).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
  it("preserves the disabled legacy lane without requiring an Alpha identity", async () => {
    process.argv.push("--alpha-first");
    vi.stubEnv("ZEROS_HOSTED_PROMOTION", "disabled");
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(mocked.alphaRanFirst).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });
  it("refuses the retired --beta proof", async () => {
    process.argv.push("--beta");
    await import("./ci-cli");
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(mocked.assertCurrent).not.toHaveBeenCalled();
  });

  it.each(["enabled", "disabled"])("writes ready=true after successful automatic Alpha CI with flag %s", async flag => {
    const output = await automaticBarrier(flag);
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(await readFile(output, "utf8")).toBe("ready=true\n");
    expect(process.exitCode).toBeUndefined();
    expect(mocked.assertCurrent).toHaveBeenCalledTimes(2);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each(["enabled", "disabled"])("refuses an unauthenticated automatic Alpha barrier with flag %s", async flag => {
    const output = await automaticBarrier(flag);
    mocked.automaticAlpha.mockResolvedValue(false);
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("Automatic Alpha barrier identity could not be authenticated; verify the release-alpha.yml parent run, run attempt, repository, source SHA and GITHUB_WORKFLOW_REF before retrying.");
    expect(console.log).not.toHaveBeenCalled();
    expect(mocked.waitForRequiredCI).not.toHaveBeenCalled();
    expect(mocked.assertCurrent).not.toHaveBeenCalled();
    expect(mocked.alphaBarrierUnmutated).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["enabled", "disabled"])("turns a proven pre-mutation Alpha supersession into ready=false and a green notice with flag %s", async flag => {
    const output = await automaticBarrier(flag);
    const { CandidateSupersededError } = await import("./alpha-ci");
    mocked.assertCurrent.mockRejectedValue(new CandidateSupersededError());
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(await readFile(output, "utf8")).toBe("ready=false\n");
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^::notice::.*superseded.*before.*mutation/));
    expect(console.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mocked.requiredChecks).not.toHaveBeenCalled();
    expect(mocked.alphaBarrierUnmutated).toHaveBeenCalledOnce();
  });

  it("handles supersession after the last successful poll before any mutation", async () => {
    const output = await automaticBarrier();
    const { CandidateSupersededError } = await import("./alpha-ci");
    mocked.assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new CandidateSupersededError());
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(await readFile(output, "utf8")).toBe("ready=false\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps a retry red when a prior attempt may already have mutated a destination", async () => {
    const output = await automaticBarrier();
    const { CandidateSupersededError } = await import("./alpha-ci");
    mocked.assertCurrent.mockRejectedValue(new CandidateSupersededError());
    mocked.alphaBarrierUnmutated.mockResolvedValue(false);
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never converts a generic PromotionError with the supersession message into a green no-op", async () => {
    await automaticBarrier();
    const { PromotionError } = await import("./contracts");
    mocked.assertCurrent.mockRejectedValue(new PromotionError("Candidate was superseded before mutation; run the current branch SHA"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(mocked.alphaBarrierUnmutated).not.toHaveBeenCalled();
  });

  it.each(["--verify", "worker"])("keeps automatic Alpha supersession red outside the initial wait barrier (%s)", async location => {
    const output = await automaticBarrier();
    if (location === "--verify") process.argv[2] = location;
    else vi.stubEnv("GITHUB_JOB", location);
    const { CandidateSupersededError } = await import("./alpha-ci");
    mocked.assertCurrent.mockRejectedValue(new CandidateSupersededError());
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(mocked.alphaBarrierUnmutated).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["production"])("keeps %s supersession red and emits no Alpha output even with the flag enabled", async channel => {
    const output = await automaticBarrier();
    mocked.source.channel = channel;
    mocked.source.branch = "release/0.1.20";
    const { CandidateSupersededError } = await import("./alpha-ci");
    mocked.assertCurrent.mockRejectedValue(new CandidateSupersededError());
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(mocked.automaticAlpha).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps unauthenticated manual Alpha on the full policy without ready output", async () => {
    const output = await automaticBarrier();
    vi.stubEnv("GITHUB_WORKFLOW_REF", `${mocked.source.repository}/.github/workflows/controlled-cutover.yml@refs/heads/main`);
    mocked.automaticAlpha.mockResolvedValue(false);
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["admitted", "enabled"])("writes source-bound admission proof only after successful %s barrier checks", async flag => {
    const output = await automaticBarrier();
    process.chdir(path.dirname(output));
    vi.stubEnv("ZEROS_ALPHA_FORWARD_ONLY", flag);
    vi.stubEnv("GITHUB_RUN_ID", "300"); vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledOnce());
    expect(await readFile(output, "utf8")).toBe("admission_issued=true\nready=true\n");
    expect(JSON.parse(await readFile(".context/release/alpha-admission.json", "utf8"))).toEqual({ version: 1,
      ...mocked.source, runId: "300", runAttempt: "1", mode: flag });
    expect(mocked.assertCurrent).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([true, false])("only skips a known newer destination when parent mutation evidence is unmutated=%s", async unmutated => {
    const output = await automaticBarrier();
    vi.stubEnv("ZEROS_ALPHA_FORWARD_ONLY", "enabled");
    const { AlphaAdmissionRejectedError } = await import("./alpha-frontier");
    mocked.assertCurrent.mockRejectedValue(new AlphaAdmissionRejectedError());
    mocked.alphaBarrierUnmutated.mockResolvedValue(unmutated);
    await import("./ci-cli");
    await vi.waitFor(() => expect(unmutated ? console.log : console.error).toHaveBeenCalledOnce());
    if (unmutated) expect(await readFile(output, "utf8")).toBe("ready=false\n");
    else await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
    expect(process.exitCode).toBe(unmutated ? undefined : 1);
  });

  it.each([true, false])("keeps an unavailable destination unadmitted with unmutated=%s", async unmutated => {
    const output = await automaticBarrier();
    process.chdir(path.dirname(output));
    vi.stubEnv("ZEROS_ALPHA_FORWARD_ONLY", "enabled");
    const { AlphaAdmissionRejectedError } = await import("./alpha-frontier");
    mocked.assertCurrent.mockRejectedValue(new AlphaAdmissionRejectedError("Alpha live API/schema identity is unavailable"));
    mocked.alphaBarrierUnmutated.mockResolvedValue(unmutated);
    await import("./ci-cli");
    await vi.waitFor(() => expect(unmutated ? console.log : console.error).toHaveBeenCalledOnce());
    if (unmutated) {
      expect(await readFile(output, "utf8")).toBe("ready=false\n");
      expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^::notice::.*not admitted.*before.*mutation/));
      expect(console.error).not.toHaveBeenCalled();
    } else {
      await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
      expect(console.log).not.toHaveBeenCalled();
    }
    await expect(readFile(".context/release/alpha-admission.json")).rejects.toMatchObject({ code: "ENOENT" });
    expect(process.exitCode).toBe(unmutated ? undefined : 1);
    expect(mocked.requiredChecks).not.toHaveBeenCalled();
  });

  it("waits for a destination another release has made unavailable, then admits this candidate", async () => {
    const output = await automaticBarrier();
    process.chdir(path.dirname(output));
    vi.stubEnv("ZEROS_ALPHA_FORWARD_ONLY", "enabled");
    vi.stubEnv("GITHUB_RUN_ID", "300"); vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
    const { AlphaDestinationUnavailableError } = await import("./alpha-frontier");
    mocked.assertCurrent.mockRejectedValueOnce(new AlphaDestinationUnavailableError("Alpha live API/schema identity is unavailable"))
      .mockResolvedValue(undefined);
    mocked.requiredChecks.mockResolvedValue([{ workflow: "Preflight", runId: 100, attempt: 1, succeeded: true }]);
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown[]>, options: { failFast?: boolean }) => {
      expect(options.failFast).toBe(true);
      for (;;) { const evidence = await read(); if (evidence.length) return evidence; }
    });
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Alpha gate succeeded")));
    expect(await readFile(output, "utf8")).toBe("admission_issued=true\nready=true\n");
    expect(mocked.assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(process.exitCode).toBeUndefined();
  });

  it("waits out a provider that refuses requests, instead of ending a candidate over one of them", async () => {
    const output = await automaticBarrier();
    const { ProviderUnavailableError } = await import("./io");
    mocked.automaticAlpha.mockRejectedValueOnce(new ProviderUnavailableError()).mockResolvedValue(true);
    mocked.requiredWorkflows.mockRejectedValueOnce(new ProviderUnavailableError()).mockResolvedValue([{ file: "preflight.yml", name: "Preflight" }]);
    mocked.requiredChecks.mockRejectedValueOnce(new ProviderUnavailableError())
      .mockResolvedValue([{ workflow: "Preflight", runId: 100, attempt: 1, succeeded: true }]);
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown[]>) => {
      for (;;) { const evidence = await read(); if (evidence.length) return evidence; }
    });
    const pauses: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms: number) => { pauses.push(ms); done(); }) as never);
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Alpha gate succeeded")));
    expect(await readFile(output, "utf8")).toBe("ready=true\n");
    expect(process.exitCode).toBeUndefined();
    expect(pauses).toEqual([60_000, 60_000]);
  });

  it("turns a provider that refuses for 75 minutes red, and one refusal outside the first wait at once", async () => {
    const output = await automaticBarrier();
    const { ProviderUnavailableError } = await import("./io");
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocked.requiredChecks.mockRejectedValue(new ProviderUnavailableError());
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown[]>) => {
      for (let minute = 0; minute < 80; minute++) { await read(); now += 60_000; }
      throw new Error("never red");
    });
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining("75 minutes")));
    expect(process.exitCode).toBe(1);
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });

    vi.resetModules();
    process.exitCode = undefined;
    vi.stubEnv("GITHUB_JOB", "worker");
    const again = await import("./io");
    mocked.requiredChecks.mockRejectedValue(new again.ProviderUnavailableError());
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown>) => read());
    await import("./ci-cli");
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
  });

  it("asks once a minute while the gate isn't green, and for everything else every third minute", async () => {
    await automaticBarrier();
    let now = 1_000_000, minutes = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocked.requiredChecks.mockImplementation(async () => [{ workflow: "Preflight", runId: 100, attempt: 1, succeeded: minutes === 30 }]);
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<{ succeeded: boolean }[]>, options: { sleep: (ms: number) => Promise<void> }) => {
      const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms: number) => { now += ms; done(); }) as never);
      try { for (;; minutes++) { if ((await read())[0]?.succeeded) return; await options.sleep(10_000); } } finally { timer.mockRestore(); }
    });
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Alpha gate succeeded")));
    expect(now - 1_000_000).toBe(30 * 60_000);
    expect(mocked.requiredChecks).toHaveBeenCalledTimes(31);
    // The eleven in between, and once more on the green gate.
    expect(mocked.assertCurrent).toHaveBeenCalledTimes(12);
  });

  it("turns a destination unavailable for 45 minutes red instead of a green skip", async () => {
    const output = await automaticBarrier();
    vi.stubEnv("ZEROS_ALPHA_FORWARD_ONLY", "enabled");
    const { AlphaDestinationUnavailableError } = await import("./alpha-frontier");
    mocked.assertCurrent.mockRejectedValue(new AlphaDestinationUnavailableError("Alpha live API/schema identity is unavailable"));
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mocked.waitForRequiredCI.mockImplementation(async (read: () => Promise<unknown[]>) => {
      for (;;) { await read(); now += 60_000; }
    });
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/unavailable for 45 minutes/)));
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["--verify", "worker"])("keeps an unavailable destination red outside initial admission (%s)", async location => {
    const output = await automaticBarrier();
    if (location === "--verify") process.argv[2] = location;
    else vi.stubEnv("GITHUB_JOB", location);
    const { AlphaAdmissionRejectedError } = await import("./alpha-frontier");
    mocked.assertCurrent.mockRejectedValue(new AlphaAdmissionRejectedError("Alpha live API/schema identity is unavailable"));
    await import("./ci-cli");
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledOnce());
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalled();
    expect(mocked.alphaBarrierUnmutated).not.toHaveBeenCalled();
    await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
