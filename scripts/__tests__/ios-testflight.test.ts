import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { expect, it } from "vitest";

type Step = { run?: string; if?: string; name?: string };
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

it("runs each iOS suite once, leaving unlisted UI suites to rest and unit tests to builds", () => {
  const { jobs } = load(readFileSync(simulator.uses, "utf8")) as {
    jobs: {
      simulator: {
        strategy: { matrix: { part: string } };
        env: Record<string, string>;
        steps: Step[];
      };
    };
  };
  const { strategy, env, steps } = jobs.simulator;
  const full = strategy.matrix.part.match(/\|\| '([^']+)'/)?.[1];
  const parts: string[] = JSON.parse(full ?? "[]");
  expect(parts.length).toBeLessThanOrEqual(11);
  expect(parts).toContain("builds");
  expect(parts).toContain("session-composer");
  expect(parts).toContain("sending");
  expect(parts).toContain("new-session");
  expect(parts).toContain("new-start");
  expect(parts).toContain("rest");
  expect(new Set(parts).size).toBe(parts.length);

  // Run just the workflow's test selection, before it boots a simulator.
  const script = steps.find(({ run }) => run?.includes('case "$PART"'))?.run;
  const selection = script?.match(/tests=\(\)[\s\S]*?\besac\b/)?.[0];
  if (!selection) throw new Error("Missing simulator test selection");
  const flags = (part: string) => {
    const command = `${selection}\nprintf '%s\\n' "\${tests[@]}"`;
    const result = spawnSync("bash", ["-eu", "-c", command], {
      encoding: "utf8",
      env: { ...env, PART: part },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim().split("\n");
  };
  expect(flags("builds")).toEqual(["-only-testing:ZerosTests"]);
  expect(steps).toContainEqual({ if: "matrix.part == 'builds'", run: "swift test" });
  expect(script).toContain('if [ "$PART" != builds ]; then exit 0; fi');
  expect(flags("chat-flows")).toContain("-only-testing:ZerosUITests/SessionFlowTests");
  expect(flags("sending")).toContain("-only-testing:ZerosUITests/SessionSendingTests");
  expect(flags("new-session")).toEqual(["-only-testing:ZerosUITests/NewSessionTests"]);
  expect(flags("composer")).toContain("-only-testing:ZerosUITests/NewChatTests");
  expect(flags("new-start")).toEqual([
    "-only-testing:ZerosUITests/NewSessionProjectsTests",
    "-only-testing:ZerosUITests/NewSessionStartTests",
    "-only-testing:ZerosUITests/NewSessionEntryTests",
  ]);
  const named = parts.filter((part) => part !== "rest").flatMap(flags);
  expect(new Set(named).size).toBe(named.length);
  const skipped = named.map((flag) => flag.replace("-only-testing:", "-skip-testing:"));
  const rest = flags("rest");
  expect(rest.sort()).toEqual(skipped.sort());

  const directory = "apps/ios/UITests";
  const suites = readdirSync(directory)
    .filter((file) => file.endsWith(".swift"))
    .flatMap((file) => {
      const source = readFileSync(join(directory, file), "utf8");
      return [...source.matchAll(/^final class (\w+)\s*:\s*\w+Case\b/gm)]
        .map((match) => `ZerosUITests/${match[1]}`);
    });
  const all = ["ZerosTests", ...suites];
  const remaining = all.filter((suite) => !rest.includes(`-skip-testing:${suite}`));
  const selected = named.map((flag) => flag.replace(/^-only-testing:/, ""));
  expect([...selected, ...remaining].sort()).toEqual(all.sort());
});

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

it("gives each channel its own icon and checks the compiled 1024px icon", () => {
  const { settings } = (
    load(readFileSync("apps/ios/project.yml", "utf8")) as {
      targets: { Zeros: { settings: Record<string, Record<string, unknown>> } };
    }
  ).targets.Zeros;
  expect(settings.base).not.toHaveProperty(
    "ASSETCATALOG_COMPILER_APPICON_NAME",
  );
  expect(settings.configs).toMatchObject({
    Alpha: { ASSETCATALOG_COMPILER_APPICON_NAME: "AppIconAlpha" },
    Production: { ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon" },
  });
  for (const icon of ["AppIconAlpha", "AppIcon"]) {
    const dir = `apps/ios/App/${icon}.icon`;
    const { groups } = JSON.parse(readFileSync(`${dir}/icon.json`, "utf8")) as {
      groups: { layers: { "image-name": string }[] }[];
    };
    const images = groups.flatMap(({ layers }) =>
      layers.map((layer) => layer["image-name"]),
    );
    expect(images.length).toBeGreaterThan(0);
    for (const image of images)
      expect(statSync(`${dir}/Assets/${image}`).size).toBeGreaterThan(0);
  }
  expect(readFileSync(".github/workflows/ios.yml", "utf8")).toContain(
    "python3 Tools/check-app-icons.py DerivedData/Build/Products/{Release-Alpha,Release-Production}-iphonesimulator/Zeros.app",
  );
});

it("keeps signing secrets out of workflow commands and logs", () => {
  for (const script of [
    ...upload.steps.map((step) => step.run ?? ""),
    readFileSync("apps/ios/testflight-xcodebuild.sh", "utf8"),
  ]) {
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

it.each([
  ["Archive Alpha for iOS", "archive"],
  ["Upload Alpha to TestFlight", "exportArchive"],
])("reports a failed %s without dumping its entire log", (stepName, action) => {
  const script = upload.steps.find(({ name }) => name === stepName)?.run;
  if (!script) throw new Error(`Missing step: ${stepName}`);
  const directory = mkdtempSync(join(tmpdir(), "testflight-rehearsal-"));
  try {
    const lines = Array.from({ length: 50 }, (_, i) => `context ${i + 1}`);
    const full =
      ["build started", "error: fixture failure", ...lines].join("\n") + "\n";
    writeFileSync(
      join(directory, "xcodebuild"),
      `#!/bin/sh\nprintf '%s' '${full}' >&2\nexit "$FIXTURE_EXIT"\n`,
      { mode: 0o700 },
    );
    for (const code of [65, 0]) {
      const result = spawnSync("bash", ["-e", "-c", script], {
        cwd: "apps/ios",
        encoding: "utf8",
        env: {
          PATH: `${directory}:/usr/bin:/bin`,
          RUNNER_TEMP: directory,
          FIXTURE_EXIT: String(code),
          GITHUB_RUN_NUMBER: "1",
          APPLE_TEAM_ID: "fixture",
          APP_STORE_CONNECT_KEY_ID: "fixture",
          APP_STORE_CONNECT_ISSUER_ID: "fixture",
        },
      });
      expect(result.status).toBe(code);
      expect((result.stdout + result.stderr).trim()).toBe(
        code === 0
          ? ""
          : ["error: fixture failure", ...lines.slice(-40)].join("\n"),
      );
      const log = join(directory, `xcodebuild-${action}.log`);
      expect(readFileSync(log, "utf8")).toBe(full);
      expect(statSync(log).mode & 0o777).toBe(0o600);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("checks the runner before signing and cleans up even after a failed archive", () => {
  const archive = upload.steps.findIndex(
    (step) => step.name === "Archive Alpha for iOS",
  );
  expect(upload.steps[archive - 1]).toMatchObject({
    run: "python3 testflight_certificate.py snapshot",
    env: {
      APP_STORE_CONNECT_KEY_ID: "${{ secrets.APP_STORE_CONNECT_KEY_ID }}",
      APP_STORE_CONNECT_ISSUER_ID: "${{ secrets.APP_STORE_CONNECT_ISSUER_ID }}",
    },
    "continue-on-error": true,
  });
  expect(upload.steps.at(-2)).toMatchObject({
    run: "python3 testflight_certificate.py revoke",
    "timeout-minutes": 3,
    if: "always()",
    "continue-on-error": true,
  });
  expect(upload.steps.at(-1)?.run).toContain("signing-before.json");
});

it("only revokes the development certificate made by this build", () => {
  const result = spawnSync(
    "python3",
    ["-B", "-m", "unittest", "test_testflight_certificate"],
    {
      cwd: "apps/ios",
      encoding: "utf8",
    },
  );
  expect(result.status, result.stderr).toBe(0);
});

it("keeps signing errors and the tail without disclosing signing material", () => {
  const directory = mkdtempSync(join(tmpdir(), "testflight-log-"));
  try {
    const error = "error: Choose a certificate to revoke.";
    const log = [
      error + " Apple Development: hidden@example.org",
      ...Array(41).fill("building"),
      "-----BEGIN " + "PRIVATE KEY-----",
      "hiddenKeyPart",
      "-----END " + "PRIVATE KEY-----",
      "Serial Number: 00:AA:BB:12:34",
      'error: {"serialNumber":"AABB1234","access_token":"hiddenToken"}',
      "Authorization: Bearer hiddenCredential",
      "Authorization: Token hiddenSession",
      "key=hiddenKey",
      "token = hiddenToken",
      "serial number: 0xAABB1234",
      "eyJhidden.eyJsecret.signature",
      "archive failed",
    ];
    writeFileSync(
      join(directory, "xcodebuild"),
      "#!/bin/sh\ncat <<'EOF'\n" + log.join("\n") + "\nEOF\nexit 65\n",
      { mode: 0o700 },
    );
    const result = spawnSync("bash", ["testflight-xcodebuild.sh", "archive"], {
      cwd: "apps/ios",
      encoding: "utf8",
      env: { PATH: directory + ":/usr/bin:/bin", RUNNER_TEMP: directory },
    });
    expect(result.status).toBe(65);
    const output = result.stdout + result.stderr;
    expect(output).toContain(error);
    expect(output).toContain("archive failed");
    expect(output).not.toMatch(/hidden|AA:BB|AABB|PRIVATE KEY/i);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("tries the key first and removes every other private file even if rm fails", () => {
  const fail = 'rm() { shift; printf "%s\\n" "$@"; return 1; }';
  const result = spawnSync(
    "bash",
    ["-e", "-c", fail + "\n" + upload.steps.at(-1)!.run!],
    {
      encoding: "utf8",
      env: { RUNNER_TEMP: "/fixture" },
    },
  );
  const attempted = result.stdout.trim().split("\n");
  expect(attempted[0]).toBe("/fixture/AuthKey.p8");
  expect(attempted.sort()).toEqual([
    "/fixture/AuthKey.p8",
    "/fixture/ExportOptions.plist",
    "/fixture/signing-before.json",
    "/fixture/xcodebuild-archive.log",
    "/fixture/xcodebuild-exportArchive.log",
  ]);
});
