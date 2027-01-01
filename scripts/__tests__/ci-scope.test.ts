// The selector must never attest to a skipped lane from incomplete evidence.
// Temporary repositories exercise the same argv-array Git reads as the CLI.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { CONTROL_PLANE_DATABASE_INPUTS } from "../ci/control-plane-scope.mjs";
import {
  canonicalJson,
  collectLocalChanges,
  collectPrChanges,
  createLedger,
  decideScope,
  loadPolicy,
  matchesGlob,
  parseLabels,
  parseNameStatus,
  policyDigest,
  runCli,
  selectChecks,
  validatePolicy,
} from "../ci/scope.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const SCOPE = path.join(ROOT, "scripts/ci/scope.mjs");
const POLICY_PATH = path.join(ROOT, "scripts/ci/scope-rules.json");
const POLICY = loadPolicy(POLICY_PATH);
const SHA = "0123456789abcdef0123456789abcdef01234567";
const change = (file: string, status = "M", oldPath?: string) => ({
  path: file,
  status,
  ...(oldPath ? { oldPath } : {}),
});
const selected = (decision: ReturnType<typeof decideScope>): string[] =>
  Object.keys(decision.lanes)
    .filter((lane) => decision.lanes[lane])
    .sort();
const allPrLanes = POLICY.lane_names
  .filter((lane: string) => lane !== "ui-smoke")
  .sort();
const decide = (changes: ReturnType<typeof change>[], labels: string[] = []) =>
  decideScope({ policy: POLICY, changes, labels });
const jobIds = [
  "build",
  "control-plane-db",
  "control-plane-static",
  "macos",
  "quality",
  "secret-scan",
  "ui-smoke",
  "vitest",
];
const jobs = (
  changes: ReturnType<typeof change>[] | null,
  labels: string[] = [],
  mode = "pr",
) =>
  createLedger({
    policy: POLICY,
    decision: decideScope({ policy: POLICY, changes, labels, mode }),
    event: "pull_request",
    mode,
  }).jobs;

describe("CI scope job mapping", () => {
  it("builds and starts the engine and tests both Drive clients on folder changes", () => {
    const decision = decide([change("packages/drive-machine/src/machine.ts")]);
    expect(decision.full).toBe(false);
    expect(selectChecks(POLICY, decision)).toEqual(
      expect.arrayContaining(["root-vitest", "desktop-static", "engine-and-electron-build", "cloud-v2-worker"]),
    );
  });

  it("runs relay tests and typechecks for Worker-only changes", () => {
    const decision = decide([change("apps/relay/src/index.ts")]);
    expect(decision.full).toBe(false);
    expect(selectChecks(POLICY, decision)).toEqual(
      expect.arrayContaining(["root-vitest", "desktop-static", "bun-host-recovery"]),
    );
  });

  it("selects the simulator and layout contracts for the iOS app", () => {
    const decision = decide([change("apps/ios/Sources/ZerosCore/APIClient.swift")]);

    expect(decision.full).toBe(false);
    expect(selected(decision)).toEqual(["ios", "repository-contracts"]);
    expect(selectChecks(POLICY, decision)).toContain("ios-simulator");
  });

  it("selects the emulator for the Android app and for the inputs its tests share", () => {
    const app = decide([change("apps/android/core/src/main/kotlin/build/zeros/core/Workspace.kt")]);
    expect(app.full).toBe(false);
    expect(selected(app)).toEqual(["android", "repository-contracts"]);
    expect(selectChecks(POLICY, app)).toContain("android-build-and-emulator");

    const fixture = decide([change("apps/ios/Tests/ZerosCoreTests/Fixtures/me.json")]);
    expect(selected(fixture)).toEqual(["android", "ios", "repository-contracts"]);
    expect(selected(decide([change("styles/tokens/base.tokens.json")]))).toContain("android");
  });

  it("runs the simulator only for what the iOS app is built from, or when everything is asked for", () => {
    const ios = (...paths: string[]) => decide(paths.map(path => change(path))).lanes.ios;
    for (const path of ["package.json", "pnpm-lock.yaml", "AGENTS.md", ".github/workflows/preflight.yml", "unknown/new-owner.ts", "packages/protocol/src/remote-host.ts", "scripts/internal-release/place.mjs"])
      expect([path, ios(path)]).toEqual([path, false]);
    for (const path of ["apps/ios/project.yml", ".github/workflows/ios.yml", ".github/workflows/ci.yml"]) {
      expect([path, ios(path)]).toEqual([path, true]);
      expect(ios("package.json", path)).toBe(true);
    }
    expect(decide([change("package.json")], ["ci:full"]).lanes.ios).toBe(true);
    expect(decideScope({ policy: POLICY, changes: [change("package.json")], forceFull: true }).lanes.ios).toBe(true);
    expect(decideScope({ policy: POLICY, changes: [change("package.json")], mode: "full" }).lanes.ios).toBe(true);
    expect(ios("apps/web/lib/page.ts")).toBe(true);
    // The phone has its own copy of this answer, and a contract test compares the two.
    expect(decide([change("apps/control-plane/src/cloud/__fixtures__/agent-options-response.json")]).lanes).toMatchObject({ ios: false, "repository-contracts": true });
    // What the app's folder names outside of it. Anything else has to come into its rule first, or a change there leaves a broken phone unseen.
    const outside = spawnSync("git", ["grep", "-hoE", "(packages|styles|apps/[a-z-]+)/[A-Za-z0-9_./-]+", "--", "apps/ios/*.swift", "apps/ios/*.yml", "apps/ios/*.sh", "apps/ios/*.py"], { encoding: "utf8" });
    expect([...new Set(outside.stdout.split("\n").map(path => path.replace(/\.$/, "")).filter(path => path && !path.startsWith("apps/ios/")))].sort()).toEqual([
      "apps/web/lib/page.ts",
      "styles/tokens", // design-colors.py, which Vitest runs and not the iPhone job
    ]);
  });

  it("runs the emulator only for what the Android app is built from, or when everything is asked for", () => {
    const android = (...paths: string[]) => decide(paths.map(path => change(path))).lanes.android;
    for (const path of ["package.json", "pnpm-lock.yaml", ".github/workflows/preflight.yml", "unknown/new-owner.ts", "apps/ios/project.yml"])
      expect([path, android(path)]).toEqual([path, false]);
    for (const path of ["apps/android/settings.gradle.kts", ".github/workflows/android.yml", ".github/workflows/ci.yml"])
      expect([path, android("package.json", path)]).toEqual([path, true]);
    expect(decide([change("package.json")], ["ci:full"]).lanes.android).toBe(true);
    const outside = spawnSync("git", ["grep", "-hoE", "(packages|styles|apps/[a-z-]+)/[A-Za-z0-9_./-]+", "--", "apps/android"], { encoding: "utf8" });
    for (const path of new Set(outside.stdout.split("\n").map(path => path.replace(/\.$/, "")).filter(path => path && !path.startsWith("apps/android"))))
      expect([path, android(/\.[a-z]+$/.test(path) ? path : path + "/a.json")]).toEqual([path, true]);
  });

  it("routes the migration exception registry to its database and contract checks", () => {
    expect(selected(decide([change("scripts/migration-expand-exceptions.ts")]))).toEqual([
      "control-plane", "control-plane-db", "repository-contracts",
    ]);
  });

  it("registers all eight database partitions without changing job selection", () => {
    const database = POLICY.checks["control-plane-database"];
    expect(database.execution_group).toBe("control-plane-database-matrix-8");
    expect(database.commands).toEqual([
      "pnpm --dir apps/control-plane exec vitest run --shard=<i>/8 --reporter=json --outputFile.json=<report>",
    ]);
    expect(database.when).toEqual({
      always: false,
      full: true,
      any_lanes: ["control-plane-db"],
    });
  });

  it("maps the current workload groups to the checks they execute", () => {
    expect(Object.keys(POLICY.jobs ?? {}).sort()).toEqual(jobIds);
    expect(POLICY.jobs?.quality).toEqual([
      "desktop-static",
      "ui-source-guard",
      "protocol-package-static",
      "web-static-and-tests",
      "marketing-static",
      "release-contracts",
      "changed-prettier-advisory",
    ]);
    expect(POLICY.jobs?.vitest).toEqual([
      "root-vitest",
      "bun-host-recovery",
      "web-static-and-tests",
      "codex-keeper-pin",
      "preload",
      "design-containment",
      "catalog-and-provider-runtime",
      "runtime-surface-review",
      "engine-migrations",
      "backend-migration-guards",
      "dependency-licenses-audit",
      "release-and-security-static",
      "adapter-fixtures",
      "protocol-advisory",
      "settings-schema-generation",
    ]);
    expect(POLICY.jobs?.build).toEqual([
      "renderer-build",
      "engine-and-electron-build",
      "web-and-marketing-build",
    ]);
    expect(POLICY.jobs?.macos).toEqual([
      "source-sync-macos",
      "unsigned-packaging-proof",
    ]);
    expect(POLICY.jobs?.["control-plane-db"]).toEqual([
      "control-plane-database",
      "control-plane-reports",
    ]);
    expect(POLICY.jobs?.["ui-smoke"]).toEqual(["composer-full"]);
    expect(POLICY.jobs?.["control-plane-static"]).toEqual([
      "control-plane-static",
    ]);
    expect(POLICY.jobs?.["secret-scan"]).toEqual(["commit-range-secrets"]);
  });

  it("selects jobs from check predicates while keeping mandatory jobs on", () => {
    expect(jobs([change("SECURITY.md")])).toEqual({
      build: false,
      "control-plane-db": false,
      "control-plane-static": true,
      macos: false,
      quality: false,
      "secret-scan": true,
      "ui-smoke": false,
      vitest: false,
    });
    for (const changes of [
      [change("apps/desktop/src/renderer/app-shell.tsx")],
      [change("apps/control-plane/src/index.ts")],
      [change("apps/web/functions/health.ts")],
    ]) {
      const decision = decide(changes);
      const checks = selectChecks(POLICY, decision);
      expect(jobs(changes)).toEqual(
        Object.fromEntries(
          Object.entries(POLICY.jobs ?? {}).map(([id, mapped]) => [
            id,
            (mapped as string[]).some((check) => checks.includes(check)),
          ]),
        ),
      );
    }
  });

  it("selects all jobs in full mode and keeps path fallback separate from composer", () => {
    expect(jobs(null, [], "full")).toEqual(
      Object.fromEntries(jobIds.map((id) => [id, true])),
    );
    for (const changes of [null, [], [change("package.json")]]) {
      expect(jobs(changes)).toEqual(
        Object.fromEntries(jobIds.map((id) => [id, id !== "ui-smoke"])),
      );
    }
    expect(
      jobs([change("SECURITY.md")], ["ci:ui-smoke"]),
    ).toHaveProperty("ui-smoke", true);
  });

  it("rejects invalid maps and unmapped required checks", () => {
    for (const patch of [
      { jobs: {} },
      { jobs: { ...POLICY.jobs, quality: ["unknown-check"] } },
      { jobs: { ...POLICY.jobs, quality: [] } },
      { jobs: { ...POLICY.jobs, Bad_Job: ["root-vitest"] } },
      { jobs: { ...POLICY.jobs, "ui-smoke": ["root-vitest"] } },
      {
        checks: {
          ...POLICY.checks,
          "unmapped-required": {
            when: { always: true, full: true, any_lanes: [] },
            execution_group: "test",
            commands: ["pnpm check:preload"],
          },
        },
      },
    ]) {
      expect(() => validatePolicy({ ...POLICY, ...patch })).toThrow(/policy/i);
    }
  });

  it("accounts for every required check or explicitly records where it runs", () => {
    const mapped = new Set(Object.values(POLICY.jobs ?? {}).flat());
    for (const [id, check] of Object.entries(POLICY.checks)) {
      if ((check as { advisory?: boolean }).advisory || mapped.has(id))
        continue;
      expect(check, id).toHaveProperty("runs_elsewhere");
      expect(
        (check as { runs_elsewhere: string }).runs_elsewhere,
        id,
      ).toBeTruthy();
    }
  });
});

describe("CI scope globs", () => {
  it.each([
    ["docs/**/*.md", "docs/ci.md", true],
    ["docs/**/*.md", "docs/cloud-workspace/architecture.md", true],
    ["docs/**/*.md", "Docs/ci.md", false],
    ["docs/**/*.md", "other/docs/ci.md", false],
    ["docs/**/*.md", "docs/ci.md\n", false],
    ["scripts/check-*", "scripts/check-ui.mjs", true],
    ["scripts/check-*", "scripts/check-tools/check-ui.mjs", false],
    ["**/.npmrc", ".npmrc", true],
    ["**/.npmrc", "apps/web/.npmrc", true],
    ["apps/?eb/**", "apps/web/.hidden/file.ts", true],
    ["apps/?eb/**", "apps/longweb/file.ts", false],
    ["file?.ts", "file\u{1f600}.ts", true],
    ["literal[1].ts", "literal[1].ts", true],
    ["literal[1].ts", "literal1.ts", false],
    ["{a,b}.ts", "a.ts", false],
    ["!file.ts", "file.ts", false],
    ["apps/**", "apps/web/line\nname.ts", true],
  ])("matches %s against %s as %s", (glob, file, expected) => {
    expect(matchesGlob(file, glob)).toBe(expected);
  });
});

describe("CI scope path ownership", () => {
  it.each([
    "apps/control-plane/src/cloud/channels.json",
    "apps/control-plane/src/cloud/channel-policy.ts",
    "apps/desktop/shared/cloud-workspace-channel.ts",
    "scripts/release/channel-policy.mjs",
  ])("checks every shared cloud channel policy consumer for %s", (file) => {
    const decision = decide([change(file)]);
    expect(decision.full).toBe(false);
    expect(selected(decision)).toEqual(
      expect.arrayContaining([
        "control-plane",
        "desktop-renderer",
        "desktop-engine",
        "electron",
        "packaging",
        "cloud-runtime",
      ]),
    );
    expect(selectChecks(POLICY, decision)).toEqual(
      expect.arrayContaining([
        "root-vitest",
        "desktop-static",
        "control-plane-static",
        "release-contracts",
        "renderer-build",
        "engine-and-electron-build",
      ]),
    );
  });

  it("unions every matching rule and every changed path", () => {
    const renderer = decide([
      change("apps/desktop/src/renderer/app-shell.tsx"),
    ]);
    const web = decide([change("apps/web/functions/health.ts")]);
    const combined = decide([
      change("apps/web/functions/health.ts"),
      change("apps/desktop/src/renderer/app-shell.tsx"),
    ]);
    expect(selected(combined)).toEqual(
      [...new Set([...selected(renderer), ...selected(web)])].sort(),
    );
    expect(renderer.full).toBe(false);
    expect(renderer.lanes["desktop-engine"]).toBe(false);
    expect(renderer.lanes["cloud-runtime"]).toBe(true);
    expect(selected(decide([change("styles/zeros-tokens.css")]))).toEqual([
      "desktop-renderer",
      "marketing",
      "web",
    ]);
  });

  it("retains both rename owners and the owner of a deletion or type change", () => {
    const oldPath = "apps/web/functions/example.ts";
    const newPath = "apps/desktop/src/renderer/example.ts";
    const renamed = decide([change(newPath, "R100", oldPath)]);
    expect(selected(renamed)).toEqual(
      selected(decide([change(oldPath, "D"), change(newPath, "A")])),
    );
    expect(renamed.full).toBe(false);
    for (const status of ["D", "T"]) {
      expect(selected(decide([change(oldPath, status)]))).toEqual(
        selected(decide([change(oldPath)])),
      );
    }
    expect(decide([change(newPath, "R100", "unknown/old.ts")]).full).toBe(true);
    expect(decide([change(newPath, "R100", "package.json")]).full).toBe(true);
  });

  it("selects layout checks for removed or reintroduced docs and limits the docs-only lane", () => {
    expect(selected(decide([change("SECURITY.md")]))).toEqual([
      "docs-only",
    ]);
    expect(
      selected(decide([change("SECURITY.md", "D")])),
    ).toEqual(["repository-contracts"]);
    expect(selected(decide([change("docs/new-guide.md", "A")]))).toEqual([
      "repository-contracts",
    ]);
    expect(selected(decide([change("docs/new-guide.md")]))).toEqual(["repository-contracts"]);
    expect(selected(decide([change("docs/legacy.md", "D")]))).toEqual(["repository-contracts"]);
    expect(selected(decide([change("agents/skills/zeros-ui.md")]))).toEqual([
      "desktop-renderer",
      "repository-contracts",
    ]);
  });

  it.each([
    ["agents/zstack/changes/new-lesson.md", "A", ["repository-contracts"]],
    ["agents/zstack/principles.md", "M", ["repository-contracts"]],
    ["apps/desktop/resources/bin/zeros", "M", ["desktop-engine", "macos", "packaging"]],
    [
      "apps/desktop/resources/zeros-local-cli-skill/skills/zeros-local-cli/SKILL.md",
      "M",
      ["desktop-engine", "macos", "packaging"],
    ],
    [
      "apps/desktop/resources/zeros-design-skill/SKILL.md",
      "A",
      ["design-containment", "desktop-engine", "macos", "packaging"],
    ],
    ["CONTRIBUTING.md", "M", ["docs-only"]],
  ])("owns %s (%s) without the all-lanes fallback", (file, status, lanes) => {
    const decision = decide([change(file, status)]);
    expect(decision.full).toBe(false);
    expect(selected(decision)).toEqual(lanes);
  });

  it("derives database ownership from the existing input list", () => {
    for (const input of CONTROL_PLANE_DATABASE_INPUTS) {
      const file = input.endsWith("/") ? `${input}scope-input.ts` : input;
      expect(decide([change(file)]).lanes["control-plane-db"], file).toBe(true);
    }
    expect(
      decide([change("packages/protocol/src/cloud-v2-relay.ts")]).lanes[
        "control-plane-db"
      ],
    ).toBe(true);
    expect(
      decide([change("apps/desktop/src/engine/git/diff.ts")]).lanes[
        "control-plane-db"
      ],
    ).toBe(false);
    expect(
      decide([change("apps/control-plane/.env.example")]).lanes[
        "control-plane-db"
      ],
    ).toBe(true);
    for (const rule of POLICY.path_rules) {
      if (rule.lanes.includes("control-plane-db")) {
        expect(rule.input_source).toBe("control-plane-database");
      }
    }
  });

  it.each([
    "scripts/ui-smoke-composer.mjs",
    "scripts/ui-smoke/new-scenario.mjs",
    "scripts/ui-smoke-new-harness.ts",
    "apps/desktop/src/renderer/harnesses/harness-tools.tsx",
  ])(
    "selects smoke-harness checks for %s without full composer smoke",
    (file) => {
      const decision = decide([change(file)]);
      expect(decision.full).toBe(false);
      expect(decision.lanes["smoke-harness"]).toBe(true);
      expect(decision.lanes["ui-smoke"]).toBe(false);
      expect(selectChecks(POLICY, decision)).toContain("root-vitest");
      expect(selectChecks(POLICY, decision)).not.toContain("composer-full");
    },
  );

  it.each(["smoke-engine-profile", "smoke-host-bun", "smoke-profile-recovery", "smoke-profile-mounts", "profile-recovery-fixtures", "compare-engine-profiles"])("runs the engine build job when %s changes", name => {
    const decision = decide([change(`scripts/${name}.mjs`)]);
    expect(decision.full).toBe(false);
    expect(selectChecks(POLICY, decision)).toContain("engine-and-electron-build");
    expect(decision.lanes.packaging).toBe(true);
  });

  it("fails closed for global, unknown, empty, oversized or unreadable changes", () => {
    const shared = [
      [change("package.json")],
      [change("scripts/ci/scope-rules.json")],
      [change("unknown/new-owner.ts")],
    ];
    for (const changes of [
      ...shared,
      [],
      Array.from({ length: 301 }, (_, index) =>
        change(`apps/web/file-${index}.ts`),
      ),
      null,
    ]) {
      const decision = decideScope({ policy: POLICY, changes });
      expect(decision.full).toBe(true);
      expect(selected(decision)).toEqual(allPrLanes.filter(lane => !["android", "ios"].includes(lane) || !shared.some(one => one === changes)));
      expect(decision.reasons.length).toBeGreaterThan(0);
      expect(selectChecks(POLICY, decision)).not.toContain("composer-full");
    }
    const threeHundred = Array.from({ length: 300 }, (_, index) =>
      change(`apps/web/file-${index}.ts`),
    );
    expect(decide([...threeHundred, threeHundred[0]!]).full).toBe(false);
    expect(
      decideScope({ policy: POLICY, changes: [change("apps/web/a.ts", "U")] })
        .full,
    ).toBe(true);
  });

  it("keeps force-full in PR mode separate from explicit composer requests", () => {
    const decision = decideScope({
      policy: POLICY,
      changes: [],
      forceFull: true,
    });
    expect(selected(decision)).toEqual(allPrLanes);
    expect(decision.lanes["ui-smoke"]).toBe(false);
  });

  it("selects every lane in full mode without reading paths", () => {
    const decision = decideScope({
      policy: POLICY,
      mode: "full",
      changes: null,
    });
    expect(decision.full).toBe(true);
    expect(Object.values(decision.lanes).every((value) => value === true)).toBe(
      true,
    );
    expect(selectChecks(POLICY, decision)).toContain("composer-full");
  });

  it.each([
    "apps/desktop/src/engine/drive/reconcile.ts",
    "apps/desktop/src/engine/__tests__/drive-folders.test.ts",
  ])("runs Drive on macOS for %s", (file) => {
    const checks = selectChecks(POLICY, decide([change(file)]));
    expect(checks).toContain("source-sync-macos");
    expect(POLICY.checks["source-sync-macos"].commands).toContain(
      "pnpm exec vitest run apps/desktop/src/engine/__tests__/drive-",
    );
  });

  it("uses offline web checks and has no deployed Pages probe", () => {
    expect(canonicalJson(POLICY)).not.toContain("check:web-deploy");
    const checks = selectChecks(
      POLICY,
      decide([change("apps/web/functions/health.ts")]),
    );
    const commands = checks.flatMap((id: string) => POLICY.checks[id].commands);
    expect(commands).toContain("npm --prefix apps/web run typecheck");
    expect(commands).toContain("npm --prefix apps/web test");
    expect(commands).toContain("npm --prefix apps/web run build:standalone");
    expect(commands).toContain("pnpm check:deep-link-schemes");
  });
});

describe("CI scope additive requests", () => {
  it.each([
    ["ci:ui-smoke", "ui-smoke"],
    ["ci:macos", "macos"],
    ["ci:control-plane-db", "control-plane-db"],
    ["ci:packaging", "packaging"],
    ["ci:web", "web"],
  ])("adds %s without removing floor lanes", (label, lane) => {
    const changes = [change("apps/desktop/src/renderer/app-shell.tsx")];
    const floor = decide(changes);
    const requested = decide(changes, [label]);
    expect(requested.lanes[lane]).toBe(true);
    for (const owner of selected(floor))
      expect(requested.lanes[owner]).toBe(true);
    expect(decide(changes).lanes).toEqual(floor.lanes);
    expect(requested.requests).toEqual([label]);
  });

  it("allows only ci:full or ci:ui-smoke to add full composer smoke", () => {
    const full = decide([change("SECURITY.md")], ["ci:full"]);
    expect(Object.values(full.lanes).every((value) => value === true)).toBe(
      true,
    );
    expect(full.full).toBe(true);
    expect(
      decide([change("package.json")], ["ci:ui-smoke"]).lanes["ui-smoke"],
    ).toBe(true);
    for (const label of [
      "ci:macos",
      "ci:control-plane-db",
      "ci:packaging",
      "ci:web",
    ]) {
      expect(
        decide([change("SECURITY.md")], [label]).lanes[
          "ui-smoke"
        ],
      ).toBe(false);
    }
  });

  it("selects macOS checks when requested above a documentation floor", () => {
    const decision = decide(
      [change("SECURITY.md")],
      ["ci:macos"],
    );
    expect(selectChecks(POLICY, decision)).toContain("source-sync-macos");
  });

  it("parses GitHub label objects, ignores other labels and deduplicates requests", () => {
    expect(
      parseLabels('[{"name":"ci:web"}, {"name":"bug"}, "ci:macos", "ci:web"]'),
    ).toEqual(["ci:macos", "ci:web"]);
    expect(decide([change("apps/web/a.ts")], ["bug"]).requests).toEqual([]);
  });

  it("rejects unknown ci:* labels and malformed label input with an actionable error", () => {
    expect(() => parseLabels('["ci:weeb"]')).toThrow(/ci:weeb.*ci:web/);
    expect(() => decide([change("apps/web/a.ts")], ["ci:skip"])).toThrow(
      /Unknown CI label/,
    );
    for (const raw of ["{", "{}", "[42]", '[{"color":"blue"}]']) {
      expect(() => parseLabels(raw)).toThrow(/LABELS_JSON/);
    }
  });
});

describe("CI scope policy and ledger", () => {
  it("rejects malformed policy instead of trusting partial false outputs", () => {
    for (const patch of [
      { schema_version: 2 },
      { max_paths: 301 },
      { lane_names: ["Bad_Lane"] },
      { path_rules: [{ id: "bad", include: ["**"], lanes: ["ui-smoke"] }] },
      { path_rules: [{ id: "bad", include: ["**"], lanes: ["unknown"] }] },
      {
        path_rules: [
          { id: "bad", include: ["**"], lanes: ["control-plane-db"] },
        ],
      },
      {
        checks: {
          bad: {
            when: { always: "false", full: true, any_lanes: [] },
            commands: [],
          },
        },
      },
    ]) {
      expect(() => validatePolicy({ ...POLICY, ...patch })).toThrow(/policy/i);
    }
    expect(() => loadPolicy(`${POLICY_PATH}.missing`)).toThrow(/policy/i);
  });

  it("has a deterministic digest independent of JSON key order", () => {
    const reordered = Object.fromEntries(Object.entries(POLICY).reverse());
    expect(policyDigest(reordered)).toBe(policyDigest(POLICY));
    expect(policyDigest(POLICY)).toMatch(/^[a-f0-9]{64}$/);
    expect(canonicalJson({ z: { b: false, a: true }, a: 1 })).toBe(
      '{"a":1,"z":{"a":true,"b":false}}',
    );
  });

  it("emits the canonical, bounded v1 ledger with boolean lane values", () => {
    const decision = decide([change("apps/web/a.ts")], ["ci:macos", "ci:web"]);
    decision.reasons.push(
      ...Array.from(
        { length: 400 },
        (_, index) => `${index}: ${"\u{1f600}".repeat(20_000)}`,
      ),
    );
    const ledger = createLedger({
      decision,
      policy: POLICY,
      event: "pull_request",
      mode: "pr",
      baseSha: SHA,
      sourceSha: SHA,
      testedSha: SHA,
    });
    expect(ledger.schema).toBe("zeros.ci-selection/v1");
    expect(Object.keys(ledger.jobs ?? {})).toEqual(jobIds);
    expect(Object.values(ledger.jobs ?? {})).toHaveLength(jobIds.length);
    expect(
      Object.values(ledger.jobs ?? {}).every(
        (value) => typeof value === "boolean",
      ),
    ).toBe(true);
    expect(Object.keys(ledger)).toEqual(Object.keys(ledger).sort());
    expect(Object.keys(ledger.lanes)).toEqual([...POLICY.lane_names].sort());
    expect(
      Object.values(ledger.lanes).every((value) => typeof value === "boolean"),
    ).toBe(true);
    expect(ledger.requests).toEqual(["ci:macos", "ci:web"]);
    expect(Buffer.byteLength(canonicalJson(ledger))).toBeLessThanOrEqual(
      64 * 1024,
    );
    expect(JSON.parse(canonicalJson(ledger))).toEqual(ledger);
    expect(() =>
      createLedger({
        decision: { ...decision, lanes: { ...decision.lanes, web: "false" } },
        policy: POLICY,
        event: "push",
        mode: "pr",
      }),
    ).toThrow(/boolean/);
  });

  it("retains fallback and request diagnostics when many path reasons are bounded", () => {
    const changes = [
      ...Array.from({ length: 100 }, (_, index) =>
        change(`apps/web/file-${index}.ts`),
      ),
      change("unknown/file.ts"),
    ];
    const decision = decide(changes, ["ci:ui-smoke"]);
    expect(decision.full).toBe(true);
    expect(
      decision.reasons.some((reason: string) =>
        reason.startsWith("unknown-path:"),
      ),
    ).toBe(true);
    expect(
      decision.reasons.some((reason: string) =>
        reason.startsWith("label-request:"),
      ),
    ).toBe(true);
    expect(
      decision.reasons.some((reason: string) =>
        reason.startsWith("additional-reasons:"),
      ),
    ).toBe(true);
  });

  it("makes selection and its ledger independent of path and label order", () => {
    const changes = [
      change("apps/web/a.ts"),
      change("apps/desktop/src/engine/git/diff.ts"),
    ];
    const labels = ["ci:macos", "ci:web"];
    const first = decide(changes, labels);
    const second = decide([...changes].reverse(), [...labels].reverse());
    expect(first).toEqual(second);
    expect(
      canonicalJson(
        createLedger({
          decision: first,
          policy: POLICY,
          event: "pull_request",
          mode: "pr",
        }),
      ),
    ).toBe(
      canonicalJson(
        createLedger({
          decision: second,
          policy: POLICY,
          event: "pull_request",
          mode: "pr",
        }),
      ),
    );
  });
});

describe("CI scope Git evidence and CLI", () => {
  const repositories: string[] = [];
  afterEach(() => {
    for (const cwd of repositories.splice(0))
      rmSync(cwd, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const put = (cwd: string, file: string, text = "export {};\n") => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  };
  const commit = (cwd: string) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "--quiet", "-m", "scope test change");
    return git(cwd, "rev-parse", "HEAD");
  };
  function repository() {
    const cwd = mkdtempSync(path.join(tmpdir(), "ci-scope-"));
    repositories.push(cwd);
    git(cwd, "init", "--quiet");
    git(cwd, "config", "user.name", "CI Scope Test");
    git(cwd, "config", "user.email", "ci-scope@invalid.example");
    put(cwd, "apps/web/moved.ts");
    put(cwd, "apps/web/deleted.ts");
    const base = commit(cwd);
    git(cwd, "update-ref", "refs/remotes/origin/main", base);
    return { cwd, base };
  }
  const env = (base: string, head: string) => ({
    EVENT_NAME: "pull_request",
    PULL_REQUEST_BASE_SHA: base,
    PULL_REQUEST_HEAD_SHA: head,
    GITHUB_SHA: head,
  });
  const cli = (cwd: string, environment: Record<string, string>, mode = "pr") =>
    spawnSync(process.execPath, [SCOPE, "--mode", mode], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        EVENT_NAME: "",
        PULL_REQUEST_BASE_SHA: "",
        PULL_REQUEST_HEAD_SHA: "",
        MERGE_GROUP_BASE_SHA: "",
        PUSH_BEFORE_SHA: "",
        GITHUB_SHA: "",
        LABELS_JSON: "[]",
        FORCE_FULL: "false",
        GITHUB_STEP_SUMMARY: "",
        ...environment,
      },
    });

  it("parses strict UTF-8, NUL-delimited names including both rename owners", () => {
    expect(
      parseNameStatus(
        Buffer.from(
          "R100\0apps/web/a.ts\0apps/desktop/src/engine/a.ts\0D\0apps/web/b.ts\0",
        ),
      ),
    ).toEqual([
      change("apps/desktop/src/engine/a.ts", "R100", "apps/web/a.ts"),
      change("apps/web/b.ts", "D"),
    ]);
    expect(parseNameStatus(Buffer.from("M\0apps/web/line\nname.ts\0"))).toEqual(
      [change("apps/web/line\nname.ts")],
    );
    // Git zero-pads the similarity score to three digits for every partial rename or copy.
    for (const status of ["R099", "R050", "C075", "R000"]) {
      expect(parseNameStatus(Buffer.from(`${status}\0apps/web/a.ts\0apps/web/b.ts\0`))).toEqual([
        change("apps/web/b.ts", status, "apps/web/a.ts"),
      ]);
    }
    for (const status of ["R101", "R1000", "R99", "R9"]) {
      expect(() => parseNameStatus(Buffer.from(`${status}\0apps/web/a.ts\0apps/web/b.ts\0`))).toThrow(
        "unknown-status",
      );
    }
    for (const malformed of [
      Buffer.from("M\0apps/web/a.ts"),
      Buffer.from("U\0apps/web/a.ts\0"),
      Buffer.from([77, 0, 255, 0]),
      Buffer.from("M\0../web.ts\0"),
    ]) {
      expect(() => parseNameStatus(malformed)).toThrow();
    }
  });

  it("reports deletions and both rename paths without a full-set fallback", () => {
    const { cwd, base } = repository();
    mkdirSync(path.join(cwd, "apps/desktop/src/renderer"), { recursive: true });
    renameSync(
      path.join(cwd, "apps/web/moved.ts"),
      path.join(cwd, "apps/desktop/src/renderer/moved.ts"),
    );
    rmSync(path.join(cwd, "apps/web/deleted.ts"));
    const head = commit(cwd);
    const comparison = collectPrChanges({ cwd, env: env(base, head) });
    expect(comparison.reason).toBeNull();
    expect(comparison.changes).toEqual([
      change("apps/desktop/src/renderer/moved.ts", "A"),
      change("apps/web/deleted.ts", "D"),
      change("apps/web/moved.ts", "D"),
    ]);
    expect(
      decideScope({ policy: POLICY, changes: comparison.changes }).full,
    ).toBe(false);
  });

  it("fails closed for missing, zero, absent, non-ancestor or shallow bases", () => {
    const { cwd, base } = repository();
    put(cwd, "apps/web/change.ts");
    const head = commit(cwd);
    for (const badBase of ["", "0".repeat(40), SHA, "--output=unsafe"]) {
      const comparison = collectPrChanges({ cwd, env: env(badBase, head) });
      expect(comparison.changes).toBeNull();
      expect(comparison.reason).toBeTruthy();
      const result = cli(cwd, env(badBase, head));
      expect(result.status).toBe(0);
      expect(
        JSON.parse(result.stdout.split("\n")[0]!.slice(7)).lanes["ui-smoke"],
      ).toBe(false);
    }
    git(cwd, "checkout", "--quiet", "-b", "other", base);
    put(cwd, "apps/web/other.ts");
    const other = commit(cwd);
    git(cwd, "checkout", "--quiet", "--detach", head);
    expect(collectPrChanges({ cwd, env: env(other, head) }).reason).toMatch(
      /non-ancestor/,
    );

    const shallow = mkdtempSync(path.join(tmpdir(), "ci-scope-shallow-"));
    repositories.push(shallow);
    git(shallow, "clone", "--quiet", "--depth=1", `file://${cwd}`, ".");
    expect(
      collectPrChanges({ cwd: shallow, env: env(base, head) }).reason,
    ).toMatch(/shallow/);
  });

  it("validates source and tested identity and event-specific bases", () => {
    const { cwd, base } = repository();
    put(cwd, "apps/web/change.ts");
    const head = commit(cwd);
    for (const environment of [
      {
        EVENT_NAME: "merge_group",
        MERGE_GROUP_BASE_SHA: base,
        GITHUB_SHA: head,
      },
      { EVENT_NAME: "push", PUSH_BEFORE_SHA: base, GITHUB_SHA: head },
    ]) {
      expect(collectPrChanges({ cwd, env: environment }).reason).toBeNull();
      const mismatch = collectPrChanges({
        cwd,
        env: { ...environment, GITHUB_SHA: base },
      });
      expect(mismatch.reason).toMatch(/tested-sha/);
      expect(mismatch.sourceSha).toBe(base);
      expect(mismatch.testedSha).toBe(head);
    }
    expect(
      collectPrChanges({ cwd, env: { ...env(base, head), GITHUB_SHA: base } })
        .reason,
    ).toMatch(/tested-sha/);
    expect(
      collectPrChanges({
        cwd,
        env: { ...env(base, head), PULL_REQUEST_HEAD_SHA: SHA },
      }).reason,
    ).toMatch(/source/);
    expect(
      collectPrChanges({ cwd, env: { EVENT_NAME: "workflow_dispatch" } })
        .reason,
    ).toMatch(/unsupported-event/);
    const missingRepo = mkdtempSync(path.join(tmpdir(), "ci-scope-not-git-"));
    repositories.push(missingRepo);
    expect(
      collectPrChanges({ cwd: missingRepo, env: env(base, head) }).reason,
    ).toMatch(/diff-error/);
    expect(
      collectPrChanges({ cwd: missingRepo, env: env(base, head) }).testedSha,
    ).toBeNull();
  });

  it("records a PR source separately from its synthetic merge checkout", () => {
    const { cwd, base } = repository();
    git(cwd, "checkout", "--quiet", "-b", "source");
    put(cwd, "apps/web/source.ts");
    const source = commit(cwd);
    git(cwd, "checkout", "--quiet", "-b", "target", base);
    put(cwd, "apps/desktop/src/engine/later-base.ts");
    const laterBase = commit(cwd);
    git(cwd, "merge", "--quiet", "--no-ff", "-m", "synthetic merge", "source");
    const tested = git(cwd, "rev-parse", "HEAD");
    const comparison = collectPrChanges({
      cwd,
      env: { ...env(laterBase, source), GITHUB_SHA: tested },
    });
    expect(comparison).toEqual({
      baseSha: laterBase,
      sourceSha: source,
      testedSha: tested,
      changes: [change("apps/web/source.ts", "A")],
      reason: null,
    });
    expect(
      decideScope({ policy: POLICY, changes: comparison.changes }).full,
    ).toBe(false);
  });

  it("unions committed, staged, unstaged and untracked local work from origin/main", () => {
    const { cwd, base } = repository();
    put(cwd, "apps/desktop/src/renderer/committed.ts");
    const head = commit(cwd);
    put(cwd, "apps/control-plane/src/staged.ts");
    git(cwd, "add", "apps/control-plane/src/staged.ts");
    put(cwd, "apps/web/moved.ts", "export const changed = true;\n");
    put(cwd, "catalogs/untracked.json", "{}\n");
    const comparison = collectLocalChanges({ cwd });
    expect(comparison.baseSha).toBe(base);
    expect(comparison.testedSha).toBe(head);
    expect(
      comparison.changes
        .map((entry: ReturnType<typeof change>) => entry.path)
        .sort(),
    ).toEqual([
      "apps/control-plane/src/staged.ts",
      "apps/desktop/src/renderer/committed.ts",
      "apps/web/moved.ts",
      "catalogs/untracked.json",
    ]);
    const result = cli(cwd, {}, "local");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Base SHA: ${base}`);
    expect(result.stdout).toMatch(/Lane\s+Selected\s+Reasons/);
    expect(result.stdout).toContain("ci:ui-smoke");
    expect(result.stdout).toContain("ci:full");
  });

  it("emits complete GitHub outputs and matching step-summary diagnostics", () => {
    const { cwd, base } = repository();
    put(cwd, "apps/web/change.ts");
    const head = commit(cwd);
    const summary = path.join(cwd, "summary.md");
    const result = cli(cwd, {
      ...env(base, head),
      GITHUB_STEP_SUMMARY: summary,
    });
    expect(result.status).toBe(0);
    const [ledgerLine, ...lines] = result.stdout.trim().split("\n");
    expect(ledgerLine).toMatch(/^ledger=/);
    const ledger = JSON.parse(ledgerLine!.slice(7));
    expect(ledger.base_sha).toBe(base);
    expect(ledger.source_sha).toBe(head);
    expect(ledger.tested_sha).toBe(head);
    expect(ledger.mode).toBe("pr");
    expect(ledger.event).toBe("pull_request");
    expect(ledgerLine!.slice(7)).toBe(canonicalJson(ledger));
    expect(lines).toEqual([
      ...Object.keys(ledger.lanes).map(
        (lane) => `${lane}=${ledger.lanes[lane]}`,
      ),
      ...jobIds.map((id) => `job-${id}=${ledger.jobs?.[id]}`),
    ]);
    for (const reason of ledger.reasons) {
      expect(result.stderr).toContain(reason);
      expect(readFileSync(summary, "utf8")).toContain(reason);
    }
  });

  it("ignores diff evidence in full mode but rejects unknown labels before output", () => {
    const { cwd } = repository();
    const result = cli(
      cwd,
      { EVENT_NAME: "push", PUSH_BEFORE_SHA: SHA },
      "full",
    );
    expect(result.status).toBe(0);
    expect(
      Object.values(
        JSON.parse(result.stdout.split("\n")[0]!.slice(7)).lanes,
      ).every((value) => value === true),
    ).toBe(true);
    const pushWithStalePr = cli(
      cwd,
      {
        EVENT_NAME: "push",
        PULL_REQUEST_HEAD_SHA: SHA,
      },
      "full",
    );
    const pushLedger = JSON.parse(
      pushWithStalePr.stdout.split("\n")[0]!.slice(7),
    );
    expect(pushLedger.source_sha).toBe(pushLedger.tested_sha);
    const badLabel = cli(cwd, { LABELS_JSON: '["ci:skip"]' }, "full");
    expect(badLabel.status).not.toBe(0);
    expect(badLabel.stdout).toBe("");
    expect(badLabel.stderr).toMatch(/Unknown CI label.*ci:skip/);
    expect(cli(cwd, { FORCE_FULL: "maybe" }).status).not.toBe(0);
  });

  it("returns a nonzero CLI result for malformed policy with no partial output", () => {
    const { cwd } = repository();
    const policyPath = path.join(cwd, "bad-policy.json");
    writeFileSync(policyPath, "{\n");
    let stdout = "";
    let stderr = "";
    const status = runCli({
      argv: ["--mode", "pr"],
      env: {},
      cwd,
      policyPath,
      stdout: {
        write: (text: string) => {
          stdout += text;
        },
      },
      stderr: {
        write: (text: string) => {
          stderr += text;
        },
      },
    });
    expect(status).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/policy/i);
  });

  it("preserves declared event source identity in full mode independently of the checkout", () => {
    const { cwd, base } = repository();
    for (const environment of [
      { EVENT_NAME: "push", GITHUB_SHA: SHA },
      { EVENT_NAME: "merge_group", GITHUB_SHA: SHA },
      { EVENT_NAME: "pull_request", PULL_REQUEST_HEAD_SHA: SHA },
    ]) {
      const result = cli(cwd, environment, "full");
      expect(result.status).toBe(0);
      const ledger = JSON.parse(result.stdout.split("\n")[0]!.slice(7));
      expect(ledger.source_sha).toBe(SHA);
      expect(ledger.tested_sha).toBe(base);
      expect(Object.values(ledger.lanes).every((value) => value === true)).toBe(
        true,
      );
    }
    const missingRepo = mkdtempSync(
      path.join(tmpdir(), "ci-scope-full-not-git-"),
    );
    repositories.push(missingRepo);
    const result = cli(
      missingRepo,
      { EVENT_NAME: "push", GITHUB_SHA: SHA },
      "full",
    );
    expect(result.status).toBe(0);
    const ledger = JSON.parse(result.stdout.split("\n")[0]!.slice(7));
    expect(ledger.source_sha).toBe(SHA);
    expect(ledger.tested_sha).toBeNull();
  });
});
