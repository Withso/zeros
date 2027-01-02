import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { load } from "js-yaml";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/ci/retry.sh");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

// A command that fails until its counter reaches `succeedOn`.
function flaky(succeedOn: number) {
  const directory = mkdtempSync(path.join(tmpdir(), "ci-retry-"));
  directories.push(directory);
  const counter = path.join(directory, "count");
  writeFileSync(counter, "0");
  const command = `n=$(( $(cat ${counter}) + 1 )); echo $n > ${counter}; echo "Temporary failure resolving 'archive.ubuntu.com'" >&2; [ $n -ge ${succeedOn} ]`;
  return { counter, command };
}
const run = (args: string[]) => spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, CI_RETRY_DELAY_SECONDS: "0" } });

describe("CI network install retry", () => {
  it("retries a transient failure and succeeds", () => {
    const { counter, command } = flaky(3);
    const result = run(["bash", "-c", command]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(counter, "utf8").trim()).toBe("3");
    expect(result.stderr).toContain("::warning::Attempt 1/3 failed");
  });

  it("fails with the command's status after the last attempt", () => {
    const { counter, command } = flaky(99);
    const result = run(["bash", "-c", command]);
    expect(result.status).toBe(1);
    expect(readFileSync(counter, "utf8").trim()).toBe("3");
    expect(result.stderr).toContain("::error::");
  });

  it("refuses to run without a command", () => {
    expect(run([]).status).toBe(2);
  });

  it.each(["ci.yml", "preflight.yml", "scheduled.yml", "agent-runtime-qualification.yml"])(
    "retries frozen package downloads from the job's working directory in %s",
    (file) => {
      const workflow = load(readFileSync(path.join(ROOT, ".github/workflows", file), "utf8")) as any;
      const installs = Object.values<any>(workflow.jobs).flatMap(job => job.steps ?? [])
        .flatMap(step => String(step.run ?? "").split("\n").map(line => ({ step, line })))
        .filter(({ line }) => /pnpm .*install --frozen-lockfile|npm --prefix apps\/web ci/.test(line));
      expect(installs.length).toBeGreaterThan(0);
      for (const { step, line } of installs) {
        const prefix = step["working-directory"] === "apps/control-plane" ? "../../" : "";
        expect(line).toContain(`bash ${prefix}scripts/ci/retry.sh `);
        expect(step["continue-on-error"]).toBeUndefined();
      }
    },
  );

  it("retries PR metadata reads with main's helper and keeps partial pages out of the result", () => {
    const workflow = load(readFileSync(path.join(ROOT, ".github/workflows/pr-rules.yml"), "utf8")) as any;
    const steps = workflow.jobs["pr-rules"].steps;
    const checkout = steps.findIndex((step: any) => step.with?.ref === "main");
    expect(steps[checkout].with["sparse-checkout"]).toContain("scripts/ci/retry.sh");
    const reads = steps.filter((step: any) => step.run?.includes("gh api"));
    expect(reads).toHaveLength(2);
    for (const step of reads) {
      expect(steps.indexOf(step)).toBeGreaterThan(checkout);
      expect(step.run).toContain("bash main/scripts/ci/retry.sh ");
    }
    for (const step of steps) {
      if (step.run) expect(spawnSync("bash", ["-n", "-c", step.run]).status, step.name).toBe(0);
    }
    const cwd = mkdtempSync(path.join(tmpdir(), "zeros-commits-"));
    directories.push(cwd);
    mkdirSync(path.join(cwd, "main/scripts/ci"), { recursive: true });
    symlinkSync(SCRIPT, path.join(cwd, "main/scripts/ci/retry.sh"));
    const stub = path.join(cwd, "stub.sh");
    writeFileSync(stub, `gh() {
if ! test -e attempted; then touch attempted; echo '['; exit 1; fi
echo '[[]]'
}
`);
    const result = spawnSync("bash", ["-e", "-c", reads[0].run], {
      cwd, encoding: "utf8",
      env: { BASH_ENV: stub, RUNNER_TEMP: cwd, CI_RETRY_DELAY_SECONDS: "0" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(path.join(cwd, "commits.json"), "utf8").trim()).toBe("[[]]");
  });

  it("wraps every Playwright and apt network install in the workflows", () => {
    const files = [".github/workflows/ci.yml", ".github/workflows/preflight.yml", ".github/workflows/zstack-evals.yml",
      ".github/actions/runtime-closure-tools/action.yml"];
    const commands = files.flatMap((file) => {
      const doc = load(readFileSync(path.join(ROOT, file), "utf8")) as any;
      const jobs = doc.jobs ? Object.values(doc.jobs) as any[] : [{ steps: doc.runs.steps }];
      return jobs.flatMap((job) => (job.steps ?? []).map((step: any) => String(step.run ?? "")))
        .flatMap((script) => script.split("\n")).filter((line) => /playwright install|apt-get (update|install)/.test(line));
    });
    expect(commands.length).toBeGreaterThanOrEqual(8);
    for (const line of commands) expect(line, line).toMatch(/scripts\/ci\/retry\.sh"? /);
  });
});
