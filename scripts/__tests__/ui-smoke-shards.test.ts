import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  scenarioRegistry,
  selectScenarioSteps,
  selectScenarios,
  smokeShards,
  validateSmokePartition,
} from "../ui-smoke/scenarios.mjs";
import { checkPageErrors, runSmokeScenarios } from "../ui-smoke/runner.mjs";
import { parseSmokeArgs } from "../ui-smoke/cli.mjs";

// Existing serial order is preserved when adding scenarios, including the
// design-workspace dispatcher's children. Core's later phases follow file-prefetch.
const originalOrder = [
  "full-disk-access",
  "local-storage",
  "drive",
  "local-links",
  "text-selection",
  "chat-selection",
  "chat-find",
  "diagrams",
  "command-runs",
  "git-review-actions",
  "code-review",
  "review-composer-in-view",
  "cloud-github",
  "cloud-github-pr",
  "code-review-retention",
  "create-composer",
  "create-source-immediate-escape",
  "cloud-create-failure",
  "cloud-create-return",
  "cloud-create-branches",
  "cloud-create-agent",
  "create-shortcut-typing",
  "create-source-tooltip-escape",
  "workbench-status",
  "simulator-tab",
  "chat-redraws",
  "live-answer",
  "resting-words",
  "context-gauge",
  "remote-chat-dock",
  "remote-create",
  "remote-going-back",
  "remote-return",
  "review-checks",
  "html-page-frames",
  "html-notes",
  "html-notes-card",
  "claude-runtime-ui",
  "codex-runtime-ui",
  "shared-default-model",
  "composer-send-failures",
  "cloud-create-first-turn",
  "cloud-first-message",
  "parked-first-turn",
  "parked-first-turn-send",
  "question-card-scroll",
  "permission-hints",
  "conversation-summary",
  "overlay-positioning",
  "draft-indicators",
  "app-sidebar",
  "csv-table",
  "file-search",
  "sidebar-sections",
  "sidebar-add-workspaces",
  "bots",
  "chat-titles",
  "update-notice",
  "composer-editor",
  "design-mode",
  "attachment-persistence",
  "attachment-layout",
  "core-inline",
  "design-floating-chrome",
  "design-floating-chrome-edges",
  "design-workbench",
  "design-selection",
  "design-shadow-layers",
  "design-auto-layout",
  "design-spacing",
  "design-layout-gestures",
  "design-inspector-races",
  "design-inspector-edits",
  "design-layout",
  "design-layout-children",
  "design-frame-children",
  "design-authored-frame",
  "design-loading-edits",
  "design-frame-recovery",
  "design-inline-tools",
  "design-selection-tools",
  "design-layers-card",
  "design-style-card",
  "design-canvas-marks",
  "design-step-aside",
  "design-component-signs",
  "design-palette",
  "design-show-code",
  "design-right-click",
  "design-front-and-back",
  "design-full-panel",
  "design-arrow-order",
  "design-drag-room",
  "design-quick-steps",
  "design-corners",
  "design-bar",
  "design-warnings",
  "design-agent-mark",
  "design-styled-words",
  "design-words-card",
  "design-selection-actions",
  "design-several-frames",
  "design-across-frames",
  "design-copy-several",
  "design-camera",
  "design-preview",
  "design-gpu-canvas",
  "design-interaction-integrity",
  "design-panel-integrity",
  "design-canvas-refinements",
  "design-playback",
  "design-system",
  "design-live-page",
  "design-ask-agent",
  "design-style-refinements",
  "design-pages",
  "design-folders",
  "design-workspace-canvas",
  "file-prefetch",
  "personal-organization",
  "mentions",
  "composer-attachments",
  "message-hover",
  "agents-tab",
  "running-chats",
  "customize",
  "customize-redesign",
  "customize-redesign-narrow",
  "custom-providers",
  "tools",
  "native-tools",
  "codex-transcript",
  "settings-saved-project",
  "settings-project-scroll",
  "repo-settings",
  "settings-script-fields",
  "folder-workspace",
  "workspace-recovery-navigation",
  "folder-review",
  "folder-files",
  "start-from-scratch",
  "folder-auto-setup",
  "create-project-selection",
  "folder-create",
  "folder-design-setup",
  "shortcuts-list",
  "dialog-chrome",
  "terminal-workbench",
  "workspace-archives",
  "pr-actions",
  "queued-design-frame",
  "cloud-projects",
  "activity-disclosure",
  "sticky-bottom",
  "scroll-area-cleanup",
  "scroll-area-drag",
  "cloud-chat-edits",
  "local-commands",
  "cloud-handouts",
  "notify-user",
  "cloud-workspace-details",
  "file-links",
  "team-sharing",
  "team-writing",
  "subscription",
];

const runner = fileURLToPath(
  new URL("../ui-smoke-composer.mjs", import.meta.url),
);
function cli(args: string[]) {
  return spawnSync(process.execPath, [runner, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    // A list/argument-validation command must work without pnpm or a browser.
    env: {
      ...process.env,
      PATH: "/nonexistent-ui-smoke-list-bin",
      PLAYWRIGHT_BROWSERS_PATH: "/nonexistent-ui-smoke-list-browsers",
    },
  });
}

describe("UI smoke shard registry", () => {
  it("uses unique stable kebab-case IDs with explicit page fixtures", () => {
    const ids = scenarioRegistry.map((scenario) => scenario.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const scenario of scenarioRegistry) {
      expect(scenario.id).toMatch(/^[a-z]+(?:-[a-z0-9]+)*$/);
      expect(scenario.fixture.page).toBeTruthy();
      expect(scenario.fixture.viewport.width).toBeGreaterThan(0);
      expect(scenario.fixture.viewport.height).toBeGreaterThan(0);
      expect(["self", "origin"]).toContain(scenario.fixture.navigation);
    }
  });

  it("partitions every scenario exactly once across three shards", () => {
    expect(smokeShards).toHaveLength(3);
    expect(smokeShards.flat().sort()).toEqual([...originalOrder].sort());
    expect(() => validateSmokePartition()).not.toThrow();
  });

  it("rejects stale partitions instead of silently dropping or repeating work", () => {
    const duplicated = smokeShards.map((shard) => [...shard]);
    duplicated[0].push(duplicated[1][0]);
    expect(() => validateSmokePartition(duplicated)).toThrow(/more than once/);
    const missing = smokeShards.map((shard) => [...shard]);
    missing[0].pop();
    expect(() => validateSmokePartition(missing)).toThrow(/missing/);
    const unknown = smokeShards.map((shard) => [...shard]);
    unknown[0].push("unknown-scenario");
    expect(() => validateSmokePartition(unknown)).toThrow(/unknown/);
    expect(() => validateSmokePartition(smokeShards.slice(1))).toThrow(/three/);
  });

  it("keeps the original default order, including the interleaved core phases", () => {
    expect(selectScenarios().map((scenario) => scenario.id)).toEqual(
      originalOrder,
    );
    const expectedSteps = originalOrder.flatMap((id) => {
      if (id === "core-inline") return [{ id, phase: "model-menu" }];
      if (id === "file-prefetch") {
        return [
          { id },
          { id: "core-inline", phase: "diff-files" },
          { id: "core-inline", phase: "github-settings" },
          { id: "core-inline", phase: "browser-retention" },
        ];
      }
      return [{ id }];
    });
    expect(selectScenarioSteps()).toEqual(expectedSteps);
  });

  it("filters assignments in original order and keeps subscription last", () => {
    for (let index = 1; index <= 3; index += 1) {
      const assigned = smokeShards[index - 1];
      expect(selectScenarios(index).map((scenario) => scenario.id)).toEqual(
        originalOrder.filter((id) => assigned.includes(id)),
      );
      expect(selectScenarioSteps(index)).toEqual(
        selectScenarioSteps().filter((step) => assigned.includes(step.id)),
      );
      if (assigned.includes("subscription")) {
        expect(selectScenarioSteps(index).at(-1)?.id).toBe("subscription");
      }
    }
  });

  it("selects named scenarios in registry order with every step of their units", () => {
    expect(selectScenarios(undefined, ["design-pages", "core-inline"]).map(({ id }) => id))
      .toEqual(["core-inline", "design-pages"]);
    expect(selectScenarioSteps(undefined, ["core-inline"])).toEqual([
      { id: "core-inline", phase: "model-menu" },
      { id: "core-inline", phase: "diff-files" },
      { id: "core-inline", phase: "github-settings" },
      { id: "core-inline", phase: "browser-retention" },
    ]);
    expect(selectScenarioSteps(undefined, ["file-prefetch"])).toEqual([{ id: "file-prefetch" }]);
    expect(() => selectScenarios(undefined, ["design-nope"])).toThrow(/unknown ui-smoke scenario: design-nope; valid scenarios: full-disk-access, /);
    expect(() => selectScenarios(1, ["design-pages"])).toThrow(/--scenario cannot be combined with --shard/);
    expect(() => selectScenarios(undefined, [])).toThrow(/at least one/);
  });
});

describe("UI smoke arguments", () => {
  it("leaves scenarios unset without --scenario, as CI runs it", () => {
    expect(parseSmokeArgs(["--shard=2/3"])).toEqual({ list: false, format: "text", shard: 2, scenarios: undefined });
    expect(parseSmokeArgs([])).toEqual({ list: false, format: "text", shard: undefined, scenarios: undefined });
  });

  it("collects a repeatable --scenario once per id", () => {
    expect(parseSmokeArgs(["--scenario=design-pages", "--scenario=core-inline", "--scenario=design-pages"]).scenarios)
      .toEqual(["design-pages", "core-inline"]);
  });
});

describe("UI smoke CLI without Vite or Chromium", () => {
  it("lists the complete registry as JSON", () => {
    const result = cli(["--list", "--format=json"]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(originalOrder);
  });

  it.each([1, 2, 3])(
    "lists only shard %i in default relative order",
    (index) => {
      const result = cli([`--shard=${index}/3`, "--format=json", "--list"]);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(
        originalOrder.filter((id) => smokeShards[index - 1].includes(id)),
      );
    },
  );

  it("lists only the named scenarios, in registry order", () => {
    const result = cli(["--list", "--scenario=design-pages", "--scenario=core-inline", "--format=json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(["core-inline", "design-pages"]);
  });

  it("lists plain IDs when no format is requested", () => {
    const result = cli(["--list"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(originalOrder);
  });

  it.each([
    { args: ["--unknown"], message: /unknown argument/ },
    { args: ["extra"], message: /unknown argument/ },
    { args: ["--shard"], message: /--shard=k\/n/ },
    { args: ["--shard=garbage"], message: /--shard=k\/n/ },
    { args: ["--shard=1/2"], message: /must be 3/ },
    { args: ["--shard=0/3"], message: /between 1 and 3/ },
    { args: ["--shard=4/3"], message: /between 1 and 3/ },
    { args: ["--shard=-1/3"], message: /--shard=k\/n/ },
    { args: ["--shard=1.5/3"], message: /--shard=k\/n/ },
    { args: ["--shard=1/3/3"], message: /--shard=k\/n/ },
    { args: ["--shard=1/3", "--shard=2/3"], message: /duplicate/ },
    { args: ["--list", "--list"], message: /duplicate/ },
    { args: ["--format=json"], message: /requires --list/ },
    { args: ["--list", "--format=yaml"], message: /--format=json/ },
    {
      args: ["--list", "--format=json", "--format=json"],
      message: /duplicate/,
    },
    { args: ["--scenario"], message: /--scenario=<id>/ },
    { args: ["--scenario="], message: /--scenario=<id>/ },
    { args: ["--scenario=design-nope"], message: /unknown ui-smoke scenario: design-nope; valid scenarios: .*design-pages/ },
    { args: ["--list", "--scenario=design-nope"], message: /unknown ui-smoke scenario/ },
    { args: ["--scenario=design-pages", "--shard=1/3"], message: /cannot be combined with --shard/ },
  ])("rejects $args before starting a server", ({ args, message }) => {
    const result = cli(args);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(message);
    expect(result.stderr).toContain("ui-smoke-composer:");
    expect(result.stderr).not.toContain("[vite]");
  });
});

function fakeRun(shard?: number, crashId?: string,
  { retries, flaky = {}, failCheck = {}, scenarios, abandonedPageError }: {
    retries?: number; flaky?: Record<string, number>; failCheck?: Record<string, number>;
    scenarios?: string[]; abandonedPageError?: string;
  } = {}) {
  const pages: (EventEmitter & {
    viewport: { width: number; height: number };
    goto: ReturnType<typeof vi.fn>;
    route: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    setViewportSize: ReturnType<typeof vi.fn>;
  })[] = [];
  const calls: {
    id: string;
    phase?: string;
    page: (typeof pages)[number];
    regression?: string;
  }[] = [];
  const pageErrors: string[] = [];
  const check = vi.fn();
  const run = () =>
    runSmokeScenarios({
      shard,
      ...(scenarios === undefined ? {} : { scenarios }),
      harnessBase: "http://127.0.0.1:4100/apps/desktop/src/renderer/harnesses",
      pageUrl:
        "http://127.0.0.1:4100/apps/desktop/src/renderer/harnesses/harness-model-menu.html",
      check,
      pageErrors,
      ...(retries === undefined ? {} : { retries }),
      newPage: async ({ viewport }) => {
        const page = Object.assign(new EventEmitter(), {
          viewport,
          goto: vi.fn(async () => {}),
          route: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
          setViewportSize: vi.fn(async () => {}),
        });
        pages.push(page);
        return page;
      },
      loadModule: async (specifier) => {
        const exports: Record<string, unknown> = {};
        for (const scenario of scenarioRegistry.filter(
          (entry) => entry.module === specifier,
        )) {
          const handlers = scenario.phases
            ? Object.entries(scenario.phases).map(([phase, config]) => [
                phase,
                config.run,
              ])
            : [[undefined, scenario.run]];
          for (const [phase, name] of handlers) {
            exports[name!] = async ({ page, regression, check: report }) => {
              calls.push({ id: scenario.id, phase, page, regression });
              if (scenario.id === crashId) throw new Error("scenario crashed");
              if ((flaky[scenario.id] ?? 0) > 0) { flaky[scenario.id]--; throw new Error(`${scenario.id} timed out`); }
              if (abandonedPageError === scenario.id) {
                abandonedPageError = undefined;
                page.close.mockImplementationOnce(async () => {
                  page.emit("pageerror", new Error("late error from the first attempt"));
                });
              }
              if ((failCheck[scenario.id] ?? 0) > 0) {
                failCheck[scenario.id]--;
                report(`${scenario.id} check`, false, "first attempt");
                return;
              }
              report(`${scenario.id} check`, true);
            };
          }
        }
        return exports;
      },
    });
  return { run, pages, calls, pageErrors, check };
}

describe("UI smoke independent execution", () => {
  it("resolves every registered handler, including all four core phases", async () => {
    for (const scenario of scenarioRegistry) {
      const module = await import(
        new URL(
          scenario.module,
          new URL("../ui-smoke/runner.mjs", import.meta.url),
        ).href
      );
      const names = scenario.phases
        ? Object.values(scenario.phases).map((phase) => phase.run)
        : [scenario.run];
      for (const name of names)
        expect(typeof module[name], scenario.id).toBe("function");
    }
  });

  it("preserves full-run page sharing", async () => {
    const fixture = fakeRun();
    await fixture.run();
    expect(fixture.check).toHaveBeenCalledWith(
      "no uncaught page errors",
      true,
      "",
    );
    const pageFor = (id: string) =>
      fixture.calls.find((call) => call.id === id)!.page;
    expect(pageFor("code-review")).toBe(pageFor("code-review-retention"));
    expect(pageFor("composer-editor")).toBe(pageFor("design-inline-tools"));
    expect(pageFor("composer-editor")).toBe(pageFor("subscription"));
    expect(pageFor("composer-editor").viewport).toEqual({
      width: 900,
      height: 700,
    });
    expect(pageFor("composer-editor").route).not.toHaveBeenCalled();
    for (const page of fixture.pages) expect(page.close).toHaveBeenCalledOnce();
  });

  it("isolates recovery clocks while retaining page-error reporting", async () => {
    const fixture = fakeRun();
    await fixture.run();
    const recovery = fixture.calls.find(
      (call) => call.id === "design-frame-recovery",
    )!;
    const interactions = fixture.calls.filter((call) =>
      ["design-inline-tools", "design-workspace-canvas", "customize"].includes(call.id),
    );
    for (const interaction of interactions)
      expect(interaction.page).not.toBe(recovery.page);
    expect(recovery.page.close).toHaveBeenCalledOnce();
    recovery.page.emit("pageerror", new Error("recovery page error"));
    expect(fixture.pageErrors).toEqual([
      `design-frame-recovery [page ${fixture.pages.indexOf(recovery.page) + 1}]: recovery page error`,
    ]);
  });

  it("reports an uncaught error delivered while the full runner closes its main page", async () => {
    const fixture = fakeRun();
    fixture.check.mockImplementation((name) => {
      if (name !== "composer-editor check") return;
      const { page } = fixture.calls.find(call => call.id === "composer-editor")!;
      page.close.mockImplementationOnce(async () => {
        page.emit("pageerror", new Error("error while closing main"));
      });
    });
    await fixture.run();
    const { page } = fixture.calls.find(call => call.id === "composer-editor")!;
    const last = fixture.calls.filter(call => call.page === page).at(-1)!;
    expect(fixture.check).toHaveBeenCalledWith(
      "no uncaught page errors", false,
      `${last.id} [page ${fixture.pages.indexOf(page) + 1}]: error while closing main`,
    );
  });

  it.each([1, 2, 3])(
    "isolates shard %i units while preserving core's phase context and fixtures",
    async (shard) => {
      const fixture = fakeRun(shard);
      await fixture.run();
      const steps = fixture.calls.map(({ id, phase }) =>
        phase ? { id, phase } : { id },
      );
      const expectedSteps = selectScenarioSteps(shard);
      expect(steps).toEqual(expectedSteps);
      const owners = new Map<(typeof fixture.pages)[number], string>();
      for (const call of fixture.calls) {
        expect(owners.get(call.page) ?? call.id).toBe(call.id);
        owners.set(call.page, call.id);
        const scenario = scenarioRegistry.find(({ id }) => id === call.id)!;
        expect(call.page.viewport).toEqual(scenario.fixture.viewport);
        if (scenario.fixture.navigation === "origin") {
          expect(call.page.route).toHaveBeenCalledOnce();
          expect(call.page.goto).toHaveBeenCalledWith(
            expect.stringContaining("/ui-smoke-origin.html"),
          );
        }
      }
      const core = fixture.calls.filter((call) => call.id === "core-inline");
      if (core.length) {
        expect(core).toHaveLength(4);
        expect(new Set(core.map((call) => call.page)).size).toBe(1);
        expect(core[0].page.setViewportSize).toHaveBeenCalledWith({
          width: 1440,
          height: 900,
        });
        core[0].page.emit("pageerror", new Error("late page error"));
        expect(fixture.pageErrors).toEqual([
          `core-inline (${core.at(-1)!.phase}) [page ${fixture.pages.indexOf(core[0].page) + 1}]: late page error`,
        ]);
      }
      for (const page of fixture.pages)
        expect(page.close).toHaveBeenCalledOnce();
    },
  );

  it("runs named scenarios alone, each unit in its own seeded page, and checks page errors once", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => { lines.push(String(line)); });
    try {
      const fixture = fakeRun(undefined, undefined, { scenarios: ["design-canvas-refinements", "core-inline"] });
      await fixture.run();
      expect(fixture.calls.map(({ id, phase }) => (phase ? { id, phase } : { id })))
        .toEqual(selectScenarioSteps(undefined, ["core-inline", "design-canvas-refinements"]));
      const design = fixture.calls.find((call) => call.id === "design-canvas-refinements")!;
      const core = fixture.calls.filter((call) => call.id === "core-inline");
      expect(new Set(core.map((call) => call.page)).size).toBe(1);
      expect(design.page).not.toBe(core[0].page);
      expect(design.page.viewport).toEqual(scenarioRegistry.find(({ id }) => id === "design-canvas-refinements")!.fixture.viewport);
      expect(design.page.goto).toHaveBeenCalledWith(expect.stringContaining("/ui-smoke-origin.html"));
      expect(core[0].page.setViewportSize).toHaveBeenCalledWith({ width: 1440, height: 900 });
      expect(fixture.check.mock.calls.filter(([name]) => name === "no uncaught page errors")).toEqual([["no uncaught page errors", true, ""]]);
      for (const page of fixture.pages) expect(page.close).toHaveBeenCalledOnce();
      expect(lines).toContain("ui-smoke-composer: scenario — design-canvas-refinements");
    } finally { log.mockRestore(); }
  });

  it("closes every retained page when an interleaved design scenario crashes", async () => {
    const fixture = fakeRun(3, "design-inspector-races");
    await expect(fixture.run()).rejects.toThrow("scenario crashed");
    expect(fixture.calls.some((call) => call.id === "core-inline")).toBe(true);
    expect(fixture.calls.some((call) => call.id === "subscription")).toBe(
      false,
    );
    for (const page of fixture.pages) expect(page.close).toHaveBeenCalledOnce();
  });

  it("checks page errors in every shard without duplicating the full-run checkpoint", () => {
    const full = vi.fn();
    const sharded = vi.fn();
    checkPageErrors({ pageErrors: [], check: full });
    for (const shard of [1, 2, 3])
      checkPageErrors({ pageErrors: [], check: sharded, shard });
    expect(sharded.mock.calls).toEqual(full.mock.calls);
    for (const shard of [1, 2, 3]) {
      const failed = vi.fn();
      checkPageErrors({ pageErrors: ["uncaught error"], check: failed, shard });
      expect(failed).toHaveBeenCalledWith(
        "no uncaught page errors",
        false,
        "uncaught error",
      );
    }
  });
});

describe("UI smoke single retry in CI", () => {
  const summary = () => mkdtempSync(path.join(tmpdir(), "ui-smoke-summary-"));
  const withSummary = async (body: (file: string, lines: string[]) => Promise<void>) => {
    const file = path.join(summary(), "summary.md");
    writeFileSync(file, "");
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => { lines.push(String(line)); });
    vi.stubEnv("GITHUB_STEP_SUMMARY", file);
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("RUNNER_TEMP", path.dirname(file));
    try { await body(file, lines); } finally { log.mockRestore(); vi.unstubAllEnvs(); }
  };

  it("retries a crashed scenario once in a fresh page and reports the pass loudly", async () => {
    await withSummary(async (file, lines) => {
      const fixture = fakeRun(2, undefined, { retries: 1, flaky: { "design-canvas-refinements": 1 } });
      await fixture.run();
      const attempts = fixture.calls.filter((call) => call.id === "design-canvas-refinements");
      expect(attempts).toHaveLength(2);
      expect(attempts[0].page).not.toBe(attempts[1].page);
      expect(attempts[0].page.close).toHaveBeenCalled();
      expect(lines.some((line) => line.startsWith("::warning::UI smoke scenario design-canvas-refinements passed on retry") &&
        line.includes("design-canvas-refinements timed out"))).toBe(true);
      expect(readFileSync(file, "utf8")).toContain("design-canvas-refinements");
      expect(fixture.check).not.toHaveBeenCalledWith(expect.anything(), false, expect.anything());
    });
  });

  it("retries a failed check once and forwards only the passing attempt", async () => {
    await withSummary(async () => {
      const fixture = fakeRun(2, undefined, { retries: 1, failCheck: { "design-canvas-refinements": 1 } });
      await fixture.run();
      expect(fixture.check).toHaveBeenCalledWith("design-canvas-refinements check", true);
      expect(fixture.check).not.toHaveBeenCalledWith("design-canvas-refinements check", false, "first attempt");
    });
  });

  it("still fails when the retry fails too", async () => {
    await withSummary(async () => {
      const crashed = fakeRun(2, undefined, { retries: 1, flaky: { "design-canvas-refinements": 2 } });
      await expect(crashed.run()).rejects.toThrow("design-canvas-refinements timed out");
      const failed = fakeRun(2, undefined, { retries: 1, failCheck: { "design-canvas-refinements": 2 } });
      await failed.run();
      expect(failed.check).toHaveBeenCalledWith("design-canvas-refinements check", false, "first attempt");
    });
  });

  it.each([1, 2])("reports the authored-frame result after %i failed attempts", async (failures) => {
    await withSummary(async (file, lines) => {
      const id = "design-authored-frame";
      const fixture = fakeRun(undefined, undefined, {
        retries: 1, scenarios: [id], failCheck: { [id]: failures },
      });
      await fixture.run();
      const passedOnRetry = failures === 1;
      expect(fixture.check.mock.calls.filter(([name]) => name === `${id} check`))
        .toEqual([passedOnRetry ? [`${id} check`, true] : [`${id} check`, false, "first attempt"]]);
      expect(lines.some((line) => line.startsWith(`::warning::UI smoke scenario ${id} passed on retry`)))
        .toBe(passedOnRetry);
      expect(readFileSync(file, "utf8").includes(id)).toBe(passedOnRetry);
      expect(JSON.parse(readFileSync(path.join(path.dirname(file), "test-retries.jsonl"), "utf8")))
        .toEqual({ name: "UI smoke scenario " + id, outcome: passedOnRetry ? "passed" : "failed" });
    });
  });

  it.each([0, 1])("keeps a closing page's error after its retry passes with %i failed checks", async (failedChecks) => {
    await withSummary(async (file) => {
      const id = "design-authored-frame";
      const fixture = fakeRun(undefined, undefined, {
        retries: 1, scenarios: [id], failCheck: { [id]: failedChecks }, abandonedPageError: id,
      });
      await fixture.run();
      expect(fixture.calls).toHaveLength(2);
      expect(fixture.check).toHaveBeenCalledWith(`${id} check`, true);
      expect(fixture.check).toHaveBeenCalledWith(
        "no uncaught page errors", false,
        "design-authored-frame [page 1]: late error from the first attempt",
      );
      expect(readFileSync(file, "utf8")).toContain(id);
    });
  });

  it("attributes a late error to the still-open prior scenario without retrying the current scenario", async () => {
    await withSummary(async (file) => {
      const fixture = fakeRun(undefined, undefined, {
        retries: 1, scenarios: ["core-inline", "file-prefetch"],
      });
      let emitted = false;
      fixture.check.mockImplementation(name => {
        if (name !== "file-prefetch check" || emitted) return;
        const prior = fixture.calls.find(call => call.id === "core-inline")!;
        expect(prior.page.close).not.toHaveBeenCalled();
        emitted = true;
        prior.page.emit("pageerror", new Error("late core error"));
      });
      await fixture.run();
      expect(fixture.calls.filter(call => call.id === "file-prefetch")).toHaveLength(1);
      expect(fixture.check).toHaveBeenCalledWith(
        "no uncaught page errors", false,
        "core-inline (model-menu) [page 1]: late core error",
      );
      expect(readFileSync(file, "utf8")).toBe("");
    });
  });

  it("does not retry by default (local runs show every flake)", async () => {
    const fixture = fakeRun(2, undefined, { flaky: { "design-canvas-refinements": 1 } });
    await expect(fixture.run()).rejects.toThrow("design-canvas-refinements timed out");
    expect(fixture.calls.filter((call) => call.id === "design-canvas-refinements")).toHaveLength(1);
  });
});
