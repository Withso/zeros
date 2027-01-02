import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { failedTests } from "../ci/main-red.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
function run(body: string, github = true, config = "vitest.config.ts", args: string[] = []) {
  const cwd = mkdtempSync(path.join(tmpdir(), "test-retries-"));
  const read = (name: string) => existsSync(path.join(cwd, name)) ? readFileSync(path.join(cwd, name), "utf8") : "";
  try {
    symlinkSync(path.join(repo, "node_modules"), path.join(cwd, "node_modules"), "junction");
    writeFileSync(path.join(cwd, "vitest.config.mjs"), `
      import base from ${JSON.stringify(path.join(repo, config))};
      export default { test: { ...base.test, include: ["sample.test.js"], globalSetup: [], setupFiles: [], sequence: {} } };
    `);
    writeFileSync(path.join(cwd, "sample.test.js"), `
      import { it, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
      let calls = 0;
      ${body}
    `);
    const { status, stdout, stderr } = spawnSync(process.execPath, [
      path.join(repo, "node_modules/vitest/vitest.mjs"), "run", "--maxWorkers=2", ...args,
    ], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, CI: "true", NO_COLOR: "1",
      ...(github && { GITHUB_ACTIONS: "true" }), RUNNER_TEMP: cwd, GITHUB_STEP_SUMMARY: path.join(cwd, "summary") } });
    return { status, log: stdout + stderr, summary: read("summary"), records: read("test-retries.jsonl") };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const flaky = 'it("recovers", () => { if (!calls++) throw Error("first @user | %0A [link](url)"); });';
it("keeps a first failure red outside Actions including CI-only replays", () => {
  const result = run(flaky, false);
  expect(result.status).toBe(1);
  expect(result.log).toContain("first @user");
  expect(result.records).toBe("");
});

it("annotates control-plane failures without retrying them", () => {
  const result = run(flaky, true, "apps/control-plane/vitest.config.ts");
  expect(result.status, result.log).toBe(1);
  expect(result.log).toContain("::error");
  expect(result.records).toBe("");
});

it.each(["vitest.config.ts", "apps/cloud-worker/vitest.config.ts",
  "scripts/release/vitest.config.ts", "scripts/internal-release/native-shared.config.mjs", "scripts/internal-release/native-c.config.mjs"])(
  "reports recovery in %s", (config) => {
    const result = run(flaky, true, config);
    expect(result.status, result.log).toBe(0);
    expect(result.log).toMatch(/::warning::.*recovers.*first/);
    expect(result.summary.trim()).toMatch(/^- .*recovers.*first.*$/);
    expect(result.summary).not.toMatch(/@user|\[link\]\(url\)/);
    expect(JSON.parse(result.records)).toEqual({ name: "sample.test.js > recovers", outcome: "passed" });
    expect(failedTests("vitest", result.log)).toEqual([]);
  });

it.each([["verbose"], ["default", "json"]])("keeps retry warnings alongside the %s CLI reporter", (...reporters) => {
  const result = run(flaky, true, "vitest.config.ts", [
    ...reporters.map(name => "--reporter=" + name),
    "--reporter=" + path.join(repo, "scripts/ci/vitest-retries.mjs"),
  ]);
  expect(result.status, result.log).toBe(0);
  expect(result.summary).toContain("first");
  expect(result.log).toMatch(/::warning::.*%250A/);
  expect(JSON.parse(result.records).outcome).toBe("passed");
});

it("prints both errors and only the final failure in the main alert", () => {
  const result = run(flaky + 'let n = 0; it("broken", () => { if (++n <= 2) throw Error("attempt " + n); });');
  expect(result.status).toBe(1);
  expect(result.log).toContain("attempt 1");
  expect(result.log).toContain("attempt 2");
  expect(failedTests("vitest", result.log)).toEqual(["sample.test.js > broken"]);
  expect(result.records).toContain('"outcome":"failed"');
});

it.each(["beforeEach", "afterEach"])("reports a recovered %s", (hook) => {
  const result = run(`${hook}(() => { if (!calls++) throw Error("bad hook"); }); it("ok", () => {});`);
  expect(result.status, result.log).toBe(0);
  expect(result.summary).toContain("bad hook");
  expect(JSON.parse(result.records).outcome).toBe("passed");
});

it.each([
  'beforeAll(() => { throw Error("bad suite"); });',
  'afterAll(() => { throw Error("bad suite"); });',
  'throw Error("cannot load");',
  'it("crash", () => process.kill(process.pid, "SIGKILL"));',
  'it("unhandled", async () => { Promise.reject(Error("unhandled")); await new Promise(setImmediate); });',
])("keeps non-test failures red: %s", (body) => {
  const result = run(body + 'it("ok", () => {});');
  expect(result.status, result.log).toBe(1);
  expect(result.records).toBe("");
});

it("uploads retry data even from failing test jobs and keeps the reporter with CLI overrides", async () => {
  const { load } = await import("js-yaml");
  for (const workflow of ["ci", "preflight", "agent-runtime-qualification", "real-agents", "windows", "windows-terminal", "windows-exchange"]) {
    const { jobs } = load(readFileSync(path.join(repo, ".github/workflows", workflow + ".yml"), "utf8")) as any;
    for (const { steps = [] } of Object.values<any>(jobs)) {
      const commands = steps.map((step: { run?: string }) => step.run ?? "").join("\n");
      if (!/vitest run|vitest\.mjs run|pnpm test:git|test:ui-smoke|cloud-worker run test|node scripts\/smoke-host-bun\.mjs|internal-release\/\$SCRIPT/.test(commands)) continue;
      expect(steps.at(-1)).toMatchObject({ uses: "./.github/actions/upload-test-retries", if: "${{ !cancelled() }}" });
      if (commands.includes("--reporter=")) expect(commands).toMatch(/--reporter=\S*ci\/vitest-retries.mjs/);
    }
  }
});

it("refreshes the list from fake runs under one serialized scheduled writer", async () => {
  const { load } = await import("js-yaml");
  const workflow = load(readFileSync(path.join(repo, ".github/workflows/test-retries.yml"), "utf8")) as any;
  expect(Object.keys(workflow.on)).toEqual(["schedule"]);
  expect(workflow.permissions).toEqual({ actions: "read", contents: "read", issues: "write" });
  expect(workflow.concurrency).toEqual({ group: "test-retry-list", "cancel-in-progress": false });
  const result = spawnSync("python3", ["-B", "scripts/ci/test_retry_list.py"], { cwd: repo, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
});

it("keeps private host output closed while reporting the second try", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "host-retries-"));
  try {
    symlinkSync(path.join(repo, "node_modules"), path.join(cwd, "node_modules"), "junction");
    const config = path.join(cwd, "vitest.config.mjs");
    writeFileSync(config, `
      import base from ${JSON.stringify(path.join(repo, "scripts/internal-release/native-c.config.mjs"))};
      export default { ...base, root: import.meta.dirname, test: { ...base.test, include: ["sample.test.js"] } };
    `);
    writeFileSync(path.join(cwd, "sample.test.js"), `
      import { it } from "vitest";
      let n = 0;
      it("private host", () => { if (!n++) throw Error("private diagnostic"); });
    `);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { runNative } from "./scripts/internal-release/native-runner.mjs";
      process.argv.push("fixture");
      await runNative(${JSON.stringify(config)}, (_, __, completed, cleaned) => ({ok: completed && cleaned}));
    `], { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_ACTIONS: "true",
      RUNNER_TEMP: cwd, GITHUB_STEP_SUMMARY: path.join(cwd, "summary") } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("::warning::");
    expect(result.stdout).not.toContain("private diagnostic");
    expect(readFileSync(path.join(cwd, "summary"), "utf8")).toContain("passed on retry");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("does not count an expected failure as a recovery", () => {
  const result = run('it.fails("negative control", () => { throw Error("expected"); });');
  expect(result.status, result.log).toBe(0);
  expect(result.log).not.toContain("::warning::");
  expect(result.summary).toBe("");
  expect(result.records).toBe("");
});
