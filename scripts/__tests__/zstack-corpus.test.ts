import { execFileSync } from "node:child_process";
import { checkSeeds } from "../zstack/check-seeds.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { nightlyCode, nightlySummary, loadCorpus, runCorpus, runCli, splitCorpus, summarizeCases } from "../zstack/eval-corpus.mjs";
import { privateFixtureRoot } from "./zstack-fixtures";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const sha = "a".repeat(40);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const entry = (id: string) => ({ id, kind: "seeded", fixedBy: sha, area: "zstack", symptom: "fixture", rule: "fixture",
  check: "pnpm test:git scripts/__tests__/zstack.test.ts" });
const input = (id: string) => ({ id, kind: "seeded", fixedBy: sha, checkSha256: hash(entry(id).check), mutationSha256: hash(id) });
const result = (id: string, status = "caught") => ({ ...input(id), status,
  code: status === "caught" ? "regression_detected" : status === "missed" ? "parent_passed" : "zstack_revision_unavailable",
  fixed: status === "unverified" ? null : sha, parent: status === "unverified" ? null : sha });
const collection = (ids: string[]) => ({ value: { schema: "zeros.zstack-evals/v1", cases: ids.map(entry) }, inputs: ids.map(input) });

describe("corpus regression gate", () => {
  it("partitions a deterministic whole corpus without dropping the 33rd case", () => {
    const ids = Array.from({ length: 65 }, (_, n) => `case-${String(n).padStart(2, "0")}`);
    const batches = splitCorpus(ids.toReversed().map(entry));
    expect(batches.map(batch => batch.length)).toEqual([32, 32, 1]);
    expect(batches.flat().map(row => row.id)).toEqual(ids);
  });
  it.each([0, 33, -1, 1.5, NaN])("refuses an invalid batch bound %s", size => {
    expect(() => splitCorpus([entry("one")], size)).toThrow("zstack_corpus_invalid");
  });
  it("refuses empty or duplicate input identities", () => {
    expect(() => splitCorpus([])).toThrow("zstack_corpus_invalid");
    expect(() => splitCorpus([entry("one"), entry("one")])).toThrow("zstack_corpus_invalid");
  });
  it("keeps misses and unverified cases in the denominator", () => {
    const rows = [result("catch"), result("miss", "missed"), result("unknown", "unverified")];
    expect(summarizeCases(rows)).toMatchObject({ selected: 3, executed: 3, caught: 1, missed: 1, unverified: 1, notRun: 0, catchRate: 1 / 3 });
  });
  it("allows up to three stale cases but never hides a missed bug or a broken runner", () => {
    const caught = result("caught"), missed = result("missed", "missed");
    const stale = ["fixed_failed", "zstack_seed_not_applicable", "zstack_check_unsupported"].map(code =>
      ({ ...result(code, "unverified"), code }));
    expect(nightlyCode([caught, ...stale])).toBe("ok");
    expect(nightlyCode([caught, ...stale, stale[0]])).toBe("too_many_stale");
    expect(nightlyCode(stale)).toBe("too_many_stale");
    expect(nightlyCode([caught, missed, ...stale])).toBe("not_caught");
    for (const code of ["database_unavailable", "spawn_failed", "test_report_invalid", "deadline", "output_limit", "cancelled"])
      expect(nightlyCode([caught, { ...stale[0], code }])).toBe("runner_failed");
  });
  it("names the symptom, expected test, stale cases and database failures", () => {
    const cases = [result("first", "missed"), { ...result("second", "unverified"), code: "fixed_failed" },
      { ...result("third", "unverified"), code: "database_unavailable" }];
    const report = nightlySummary({ cases, summary: summarizeCases(cases), code: nightlyCode(cases), remaining: [] },
      [{ ...entry("first"), symptom: "work disappears\n## header" }]);
    expect(report).toContain("Not caught — first");
    expect(report).toContain("    work disappears ## header");
    expect(report).toContain(entry("first").check);
    expect(report).toContain("Needs renewing — second");
    expect(report).toContain("third — local test database unavailable");
    expect(report).toContain("The runner could not verify every case.");
    expect(report).not.toContain("0 cases did not run");
  });
});

describe("corpus receipt orchestration", () => {
  async function fixture(ids = ["first", "second"]) {
    const cwd = await privateFixtureRoot(roots), data = collection(ids);
    const options = { cwd, execute: true, outputDir: path.join(cwd, "run"), revision: sha };
    return { cwd, data, options };
  }
  function replay(rows: ReturnType<typeof result>[], edit = (value: any) => value, exitCode?: number) {
    return vi.fn(async (argv: string[], dependencies: any) => {
      const ids = argv.flatMap((arg, n) => arg === "--case" ? [argv[n + 1]] : []);
      const cases = ids.map(id => rows.find(row => row.id === id));
      const value = edit({ schema: "zeros.zstack-eval-receipt/v1", cases, summary: {
        selected: cases.length, caught: cases.filter(row => row?.status === "caught").length,
        missed: cases.filter(row => row?.status === "missed").length, unverified: cases.filter(row => row?.status === "unverified").length,
      } });
      await dependencies.receipt(argv[argv.indexOf("--receipt") + 1], value);
      return exitCode ?? (value.summary.caught === value.summary.selected ? 0 : 1);
    });
  }
  it("passes isolated renewal but fails a missed case regardless of previous history", async () => {
    for (const missed of [false, true]) {
      const { options, data } = await fixture();
      const rows = [result("first", missed ? "missed" : "caught"), { ...result("second", "unverified"), code: "fixed_failed" }];
      const receipt = await runCorpus(options, { load: async () => data, runBatch: replay(rows) });
      expect(receipt.status).toBe(missed ? "failed" : "passed");
      expect(receipt.report).toContain("Needs renewing — second");
      if (missed) expect(receipt.report).toContain("Not caught — first");
    }
  });
  it("executes every <=32-case batch and reports too many unanswered cases", async () => {
    const ids = Array.from({ length: 65 }, (_, n) => `case-${String(n).padStart(2, "0")}`);
    const { cwd, options, data } = await fixture(ids.toReversed());
    const rows = ids.map((id, n) => n % 2 ? { ...result(id, "unverified"), code: "fixed_failed" } : result(id));
    const runBatch = replay(rows);
    const receipt = await runCorpus(options, { load: async () => data, runBatch });
    expect(receipt).toMatchObject({ complete: true, status: "failed", code: "too_many_stale", summary: { selected: 65, executed: 65, caught: 33, unverified: 32 } });
    expect(runBatch.mock.calls.map(([argv]) => argv.filter(arg => arg === "--case").length)).toEqual([32, 32, 1]);
    expect(receipt.cases.map(row => row.id)).toEqual(ids);
    expect(await readdir(path.join(cwd, "run"))).toEqual(expect.arrayContaining(["plan.json", "batch-001.json", "batch-002.json", "batch-003.json", "progress-003.json", "receipt.json"]));
    const final = JSON.parse(await readFile(path.join(cwd, "run/receipt.json"), "utf8"));
    expect(final).toEqual(receipt);
  });
  it.each(["schema", "duplicate", "extra", "summary", "check", "status", "code"])("fails closed on a %s-corrupt batch with a retained receipt", async fault => {
    const { options, data } = await fixture();
    const runBatch = replay([result("first"), result("second")], value => {
      if (fault === "schema") value.schema = "foreign";
      if (fault === "duplicate") value.cases[1] = value.cases[0];
      if (fault === "extra") value.cases.push(result("foreign"));
      if (fault === "summary") value.summary.caught = 40;
      if (fault === "check") value.cases[0].checkSha256 = hash("different");
      if (fault === "status") value.cases[0].status = "success";
      if (fault === "code") value.cases[0].code = "parent_passed";
      return value;
    });
    expect(await runCorpus(options, { load: async () => data, runBatch })).toMatchObject({ complete: false, status: "failed", code: "zstack_corpus_batch_invalid",
      summary: { selected: 2, executed: 0, notRun: 2 } });
    expect(JSON.parse(await readFile(path.join(options.outputDir, "receipt.json"), "utf8")).status).toBe("failed");
  });
  it("does not trust success or known failure exits without their expected receipt", async () => {
    for (const exit of [0, 1]) {
      const { options, data } = await fixture();
      expect(await runCorpus(options, { load: async () => data, runBatch: async () => exit })).toMatchObject({ status: "failed", code: "zstack_corpus_receipt_missing" });
    }
  });
  it("refuses an inconsistent exit code even when a batch receipt looks green", async () => {
    const { options, data } = await fixture();
    expect(await runCorpus(options, { load: async () => data, runBatch: replay([result("first"), result("second")], v => v, 1) }))
      .toMatchObject({ status: "failed", code: "zstack_corpus_batch_invalid" });
  });
  it("keeps completed batches and every outstanding identity on cancellation", async () => {
    const ids = Array.from({ length: 33 }, (_, n) => `case-${String(n).padStart(2, "0")}`);
    const { options, data } = await fixture(ids), controller = new AbortController();
    const execute = replay(ids.map(id => result(id)));
    const runBatch = vi.fn(async (...args: Parameters<typeof execute>) => {
      const code = await execute(...args); controller.abort(); return code;
    });
    const receipt = await runCorpus(options, { load: async () => data, runBatch, signal: controller.signal });
    expect(receipt).toMatchObject({ complete: false, status: "failed", code: "cancelled", summary: { selected: 33, executed: 32, notRun: 1 }, remaining: ["case-32"] });
    expect(runBatch).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(path.join(options.outputDir, "progress-001.json"), "utf8")).remaining).toEqual(["case-32"]);
  });
  it("writes a failure receipt without exposing a thrown child error", async () => {
    const { options, data } = await fixture();
    const receipt = await runCorpus(options, { load: async () => data, runBatch: async () => { throw new Error("private child detail"); } });
    expect(receipt).toMatchObject({ status: "failed", code: "zstack_corpus_failed", complete: false });
    expect(JSON.stringify(receipt)).not.toContain("private child detail");
  });
  it("invalidates evidence when case recipes change during execution", async () => {
    const { options, data } = await fixture();
    const changed = structuredClone(data); changed.inputs[0].checkSha256 = hash("changed");
    const load = vi.fn().mockResolvedValueOnce(data).mockResolvedValue(changed);
    expect(await runCorpus(options, { load, runBatch: replay([result("first"), result("second")]) }))
      .toMatchObject({ complete: false, status: "failed", code: "source_changed" });
  });
  it("invalidates evidence when the runner changes during execution", async () => {
    const { options, data } = await fixture();
    const load = vi.fn().mockResolvedValueOnce({ ...data, toolSha256: hash("before") })
      .mockResolvedValue({ ...data, toolSha256: hash("after") });
    expect(await runCorpus(options, { load, runBatch: replay([result("first"), result("second")]) }))
      .toMatchObject({ complete: false, status: "failed", code: "source_changed" });
  });
  it("retains cancellation evidence when the corpus deadline aborts an active batch", async () => {
    const { options, data } = await fixture();
    const runBatch = async (argv: string[], dependencies: any) => {
      if (!dependencies.signal.aborted) await new Promise(resolve => dependencies.signal.addEventListener("abort", resolve, { once: true }));
      const cases = data.inputs.map(row => ({ id: row.id, status: "unverified", code: "cancelled" }));
      await dependencies.receipt(argv[argv.indexOf("--receipt") + 1], { schema: "zeros.zstack-eval-receipt/v1", cases,
        summary: { selected: 2, caught: 0, missed: 0, unverified: 2 } });
      return 1;
    };
    expect(await runCorpus({ ...options, timeoutMs: 1 }, { load: async () => data, runBatch }))
      .toMatchObject({ complete: false, status: "failed", code: "deadline", summary: { executed: 2, unverified: 2 } });
  });
  it.each(["twice", "foreign path"])("refuses a receipt callback used %s", async fault => {
    const { options, data } = await fixture();
    const valid = replay([result("first"), result("second")]);
    const runBatch = async (argv: string[], dependencies: any) => {
      if (fault === "twice") { await valid(argv, dependencies); return valid(argv, dependencies); }
      return valid(argv, { ...dependencies, receipt: (_file: string, value: any) => dependencies.receipt(path.join(options.cwd, "foreign.json"), value) });
    };
    expect(await runCorpus(options, { load: async () => data, runBatch }))
      .toMatchObject({ status: "failed", code: "zstack_corpus_batch_invalid" });
    expect(await readdir(options.cwd)).not.toContain("foreign.json");
  });
  it("never overwrites a prior attempt", async () => {
    const { options, data } = await fixture();
    await mkdir(options.outputDir); await writeFile(path.join(options.outputDir, "receipt.json"), "original evidence");
    await expect(runCorpus(options, { load: async () => data })).rejects.toThrow("zstack_corpus_output_exists");
    expect(await readFile(path.join(options.outputDir, "receipt.json"), "utf8")).toBe("original evidence");
  });
  it("plans without executing or creating evidence directories", async () => {
    const { cwd, options, data } = await fixture(), runBatch = vi.fn();
    const plan = await runCorpus({ ...options, execute: false }, { load: async () => data, runBatch });
    expect(plan).toMatchObject({ schema: "zeros.zstack-corpus-plan/v1", batches: [["first", "second"]], execute: false });
    expect(runBatch).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual([]);
  });
  it("loads recipe identities separately from prose and records absent seed definitions", async () => {
    const cwd = await privateFixtureRoot(roots);
    await mkdir(path.join(cwd, "agents/zstack/evals"), { recursive: true });
    const value = { schema: "zeros.zstack-evals/v1", cases: [{ ...entry("seed"), kind: "seeded" }] };
    await writeFile(path.join(cwd, "agents/zstack/evals/cases.json"), JSON.stringify(value));
    const before = await loadCorpus(cwd);
    value.cases[0].rule = "clearer prose";
    await writeFile(path.join(cwd, "agents/zstack/evals/cases.json"), JSON.stringify(value));
    expect((await loadCorpus(cwd)).inputs).toEqual(before.inputs);
    expect(before.inputs[0].mutationSha256).toBeNull();
  });
  it("keeps programmatic validation out of the calling job summary", async () => {
    const cwd = await privateFixtureRoot(roots), file = path.join(cwd, "summary.md");
    await writeFile(file, "existing");
    vi.stubEnv("GITHUB_STEP_SUMMARY", file);
    try {
      expect(await runCli(["--invalid"], { cwd, write: vi.fn() })).toBe(1);
      expect(await readFile(file, "utf8")).toBe("existing");
    } finally { vi.unstubAllEnvs(); }
  });
  it("rejects invalid CLI bounds without executing and provides offline help", async () => {
    const write = vi.fn();
    expect(await runCli(["--batch-size", "33"], { write })).toBe(1);
    expect(write).toHaveBeenLastCalledWith({ schema: "zeros.zstack-error/v1", code: "zstack_corpus_invalid" });
    expect(await runCli(["--help"], { write })).toBe(0);
    expect(write.mock.calls.at(-1)?.[0].help).toContain("--execute");
  });
});

it("plans only planted bugs by default and keeps all historical fixes selectable", async () => {
  const write = vi.fn();
  const { inputs } = await loadCorpus(process.cwd());
  for (const kind of ["seeded", "replay"]) {
    expect(await runCli(kind === "seeded" ? [] : ["--replays"], { write })).toBe(0);
    expect(write.mock.calls.at(-1)?.[0].batches.flat()).toEqual(inputs.filter(row => row.kind === kind).map(row => row.id));
  }
});

describe("planted bug maintenance", () => {
  it("checks all planted bugs on the current checkout", async () => {
    expect(await checkSeeds(process.cwd())).toEqual([]);
    const workflow = await readFile(".github/workflows/lint-ci.yml", "utf8");
    expect(workflow).toContain("run: node scripts/zstack/check-seeds.mjs");
  });
  it("reports missing or ambiguous targets, missing tests and renamed assertions by case", async () => {
    const cwd = await privateFixtureRoot(roots);
    const seed = path.join(cwd, "agents/zstack/evals/seeds/sample.json");
    const value = { schema: "zeros.zstack-evals/v1", cases: [{ ...entry("sample"), kind: "seeded",
      check: "pnpm test:git sample.test.ts -t 'keeps the draft'" }] };
    await mkdir(path.dirname(seed), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd });
    const failure = async () => expect(await checkSeeds(cwd, value)).toEqual([
      expect.stringMatching(/^sample .*renew this case or remove it if the code and test are gone for good/),
    ]);
    await failure();
    await writeFile(seed, JSON.stringify({ file: "source.ts", before: "save()", after: "discard()" }));
    await failure();
    const source = path.join(cwd, "source.ts"), test = path.join(cwd, "sample.test.ts");
    await writeFile(source, "save()");
    await failure();
    await writeFile(test, 'it("keeps the draft", () => {})');
    execFileSync("git", ["add", "."], { cwd });
    expect(await checkSeeds(cwd, value)).toEqual([]);
    await writeFile(source, "save(); save()");
    await failure();
    await writeFile(source, "store()");
    await failure();
    await writeFile(source, "save()");
    await writeFile(test, 'it("other test", () => {})');
    await failure();
    await rm(test);
    await failure();
  });
});
