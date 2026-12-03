import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { expect, it } from "vitest";

type Step = { run?: string; if?: string };
const workflow = load(
  readFileSync(".github/workflows/ios-testflight.yml", "utf8"),
) as {
  on: Record<string, unknown>;
  jobs: {
    simulator: { if: string; uses: string };
    upload: { if: string; needs: string; environment: string; steps: Step[] };
  };
};
const { simulator, upload } = workflow.jobs;

it("requires a fresh main dispatch, the unsigned simulator lane and environment approval", () => {
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(simulator.if).toContain("github.ref == 'refs/heads/main'");
  expect(simulator.uses).toBe("./.github/workflows/ios.yml");
  expect(upload.if).toContain("github.ref == 'refs/heads/main'");
  expect(upload.if).toContain("github.run_attempt == '1'");
  expect(upload.needs).toBe("simulator");
  expect(upload.environment).toBe("ios-testflight");
});

it("generates a device project only for the upload", () => {
  const spec = (name: string) =>
    load(readFileSync(`apps/ios/${name}.yml`, "utf8"));
  expect(spec("project")).toMatchObject({
    settings: {
      base: {
        SUPPORTED_PLATFORMS: "iphonesimulator",
        CODE_SIGNING_ALLOWED: "NO",
      },
    },
  });
  expect(spec("project-testflight")).toEqual({
    include: ["project.yml"],
    settings: { base: { SUPPORTED_PLATFORMS: "iphoneos" } },
  });
  expect(upload.steps).toContainEqual({
    run: "xcodegen generate --spec project-testflight.yml",
  });
});

it("bundles a 1024px RGB marketing icon", () => {
  const dir = "apps/ios/App/Assets.xcassets/AppIcon.appiconset";
  const { images } = JSON.parse(
    readFileSync(`${dir}/Contents.json`, "utf8"),
  ) as {
    images: { idiom: string; filename: string }[];
  };
  const marketing = images.find(({ idiom }) => idiom === "ios-marketing");
  const png = readFileSync(`${dir}/${marketing?.filename}`);
  expect(png.toString("ascii", 12, 16)).toBe("IHDR");
  expect([png.readUInt32BE(16), png.readUInt32BE(20), png[25]]).toEqual([
    1024, 1024, 2,
  ]);
});

it("keeps signing secrets out of workflow commands and logs", () => {
  for (const step of upload.steps) {
    const script = step.run ?? "";
    expect(script).not.toMatch(/\$\{\{[^}]*secrets\b/i);
    expect(script).not.toMatch(
      /\b(?:echo|printf|print|pprint|printenv|env|tee|cat)\b|\bset\s+-\w*x/i,
    );
  }
  expect(upload.steps.at(-1)).toMatchObject({
    if: "always()",
    run: expect.stringContaining('rm -f "$RUNNER_TEMP/AuthKey.p8"'),
  });
});
