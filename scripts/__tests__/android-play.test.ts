import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { expect, it } from "vitest";

type Job = {
  if?: string;
  needs?: string[];
  uses?: string;
  environment?: string;
  steps: { run?: string; uses?: string; env?: Record<string, string> }[];
};
const workflow = load(
  readFileSync(".github/workflows/android-play.yml", "utf8"),
) as { on: Record<string, unknown>; jobs: Record<string, Job> };
const { checks, build, sign } = workflow.jobs;

it("requires a fresh main dispatch, the Android checks and environment approval", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  for (const job of [checks, build, sign])
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
  expect(checks.uses).toBe("./.github/workflows/android.yml");
  expect(sign.if).toContain("github.run_attempt == '1'");
  expect(sign.needs).toEqual(["checks", "build"]);
  expect(sign.environment).toBe("android-play");
});

it("gives the upload key only to the signing step, on a machine that builds nothing", () => {
  const { steps, ...job } = sign;
  expect(
    JSON.stringify([{ ...workflow, jobs: {} }, checks, build, job]),
  ).not.toMatch(/secrets/i);
  expect(steps.filter((step) => /secrets/i.test(JSON.stringify(step)))).toEqual(
    [
      expect.objectContaining({
        env: { ANDROID_UPLOAD_KEY: "${{ secrets.ANDROID_UPLOAD_KEY }}" },
        run: expect.not.stringContaining("${{"),
      }),
    ],
  );
  for (const { run, uses } of steps) {
    expect(uses ?? "").not.toMatch(/checkout/);
    expect(run ?? "").not.toMatch(/gradle/i);
    expect(run ?? "").not.toMatch(/\bset\s+-\w*x/);
  }
});
