import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { expect, it } from "vitest";

it("runs the Windows exchange checks only for relevant pull requests and reports failures", () => {
  const path = ".github/workflows/windows-exchange.yml";
  const workflow = load(readFileSync(path, "utf8")) as {
    on: { pull_request: { paths: string[] } };
    jobs: { exchange: { steps: { run?: string }[] } };
  };
  expect(Object.keys(workflow.on)).toEqual(["pull_request"]);
  const paths = workflow.on.pull_request.paths;
  expect(paths).toContain(path);
  expect(paths).toContain("apps/desktop/electron/remote-hosts/internal-installer.ts");
  expect(paths).toContain("scripts/exclusive-file-lock.mjs");
  expect(paths).toContain("apps/desktop/electron/remote-hosts/internal-service-update.ts");
  for (const name of ["profile-lock.ts", "private-file.ts", "windows-profile.ts", "update-files.ts", "update-record.ts", "windows-start.cs"])
    expect(paths).toContain("apps/desktop/src/engine/host/" + name);
  expect(paths).toContain("scripts/internal-release/sign.mjs");
  expect(paths).not.toContain("scripts/packages/build.mjs");
  expect(paths.every(entry => !entry.includes("*"))).toBe(true);
  const job = workflow.jobs.exchange;
  expect(job).toMatchObject({ "runs-on": expect.stringMatching(/^windows-/) });
  expect(job).not.toHaveProperty("continue-on-error");
  const step = job.steps.find(s => s.run?.startsWith("pnpm exec vitest run"));
  expect(step).not.toHaveProperty("continue-on-error");
  const files = step!.run!.trim().split(/\s+/).slice(4);
  expect(files).toContain("apps/desktop/src/engine/host/__tests__/windows-installation.test.ts");
  expect(files).toContain("apps/desktop/src/engine/host/__tests__/windows-exchange.test.ts");
  expect(files).toContain("scripts/__tests__/windows-start-file.test.ts");
  for (const file of files) expect(paths).toContain(file);
});
