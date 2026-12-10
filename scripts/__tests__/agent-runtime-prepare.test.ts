import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hash } from "../agent-runtime/contracts.mjs";
import {
  checkManualEdits,
  cleanProcessEnv,
  prepareUpdate,
} from "../agent-runtime/prepare.mjs";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const packages = {
  claude: "@anthropic-ai/claude-agent-sdk",
  codex: "@openai/codex",
  cursor: "@cursor/sdk",
};
const license = (provider: keyof typeof packages, version: string) =>
  `fixture license inventory\n${packages[provider]}${provider === "codex" ? `@${version}-darwin-arm64` : `-darwin-arm64@${version}`}\n`;
const workerPin = (name: string, worker: string) => (dependency: string) =>
  `      '${dependency}':\n        specifier: ${name === dependency ? worker : "1.0.0"}\n        version: ${name === dependency ? worker : "1.0.0"}\n`;
const lock = (version: string, name = packages.cursor, worker = version) =>
  `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '${name}':\n        specifier: ${version}\n        version: ${version}\n  apps/cloud-worker:\n    dependencies:\n${[packages.cursor, packages.codex].map(workerPin(name, worker)).join("")}packages: {}\nsnapshots: {}\n`;
const keeperLock = (version: string) =>
  `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      '@openai/codex':\n        specifier: ${version}\n        version: ${version}\npackages: {}\nsnapshots: {}\n`;
/** The updater runs `pnpm --dir <companion> install --lockfile-only` for each
 * independently locked companion after the root lockfile. */
function writeLock(root: string, args: string[], text: string) {
  if (args[0] === "--dir") writeFileSync(join(root, args[1], "pnpm-lock.yaml"), keeperLock("1.1.0"));
  else writeFileSync(join(root, "pnpm-lock.yaml"), text);
}
const workerFiles = (codex: string, cursor = "1.0.0") => ({
  "apps/control-plane/package.json": `${JSON.stringify({ dependencies: { "@openai/codex": codex } }, null, 2)}\n`,
  "apps/control-plane/src/agent-credentials/codex-auth-cache.ts": `export const CODEX_AUTH_RUNTIME_VERSION="${codex}";\n`,
  "apps/cloud-worker/package.json": `${JSON.stringify(
    {
      name: "@zeros/cloud-worker",
      dependencies: {
        "@anthropic-ai/claude-agent-sdk": "1.0.0",
        "@cursor/sdk": cursor,
        "@openai/codex": codex,
      },
    },
    null,
    2,
  )}\n`,
  "apps/cloud-worker/src/drivers/codex/driver.ts": `import { spawn } from "node:child_process";\n\nexport const CODEX_VERSION = "${codex}";\n`,
  "apps/cloud-worker/src/agents.ts": `const VERSIONS = { codex: "${codex}", claude: "1.0.0", cursor: "${cursor}" };\n`,
  "apps/cloud-worker/src/__tests__/package.test.ts": `    pins: { "@openai/codex": "${codex}", "@anthropic-ai/claude-agent-sdk": "1.0.0", "@cursor/sdk": "${cursor}" } });\n    assert.equal(require(codexManifest).version, '${codex}');\n    assert.match(execFileSync(process.execPath, [codex, '--version']), /${codex.replaceAll(".", "\\\\.")}/);\n`,
});
function writeFiles(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}
function checkout(provider: keyof typeof packages = "cursor") {
  const root = mkdtempSync(join(tmpdir(), "zeros-runtime-prepare-"));
  directories.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init");
  git("config", "user.name", "Runtime test");
  git("config", "user.email", "runtime-fixture@example.invalid");
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(
      {
        dependencies: { [packages[provider]]: "1.0.0" },
        ...(provider === "codex" ? { codexProtocolVersion: "1.0.0" } : {}),
        scripts: { test: "unchanged" },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(root, "pnpm-lock.yaml"), lock("1.0.0", packages[provider]));
  writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), license(provider, "1.0.0"));
  writeFiles(root, workerFiles("1.0.0"));
  writeFiles(root, { "apps/control-plane/pnpm-lock.yaml": keeperLock("1.0.0") });
  git("add", ".");
  git("commit", "-m", "initial bot baseline");
  const main = git("rev-parse", "HEAD");
  writeFileSync(
    join(root, "adapter.ts"),
    "export const feature = 'human implementation';\n",
  );
  git("add", ".");
  git("commit", "-m", "implement the integration");
  const head = git("rev-parse", "HEAD");
  const identity = {
    schema: 1,
    provider,
    from: "1.0.0",
    version: "1.1.0",
    head,
    main,
    automation: main,
    branch: `automation/agent-runtime/${provider}/012345abcdef`,
    pr: 42,
    lastBotCommit: main,
    regenerate: false,
    createdAt: "2026-10-12T12:00:00.000Z",
  };
  return { root, git, task: { ...identity, id: hash(identity) } };
}

describe("isolated mechanical preparation", () => {
  it("prepares from the real human commit and leaves its implementation untouched", async () => {
    const { root, git, task } = checkout();
    const commands: string[][] = [];
    const execute = (command: string, args: string[]) => {
      commands.push([command, ...args]);
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0"));
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), license("cursor", "1.1.0"));
    };
    const result = await prepareUpdate(task, {
      root,
      execute,
      inspect: async () => [
        { provider: "cursor", subject: "Options", disposition: null },
      ],
    });
    expect(result.status).toBe("prepared");
    expect(result.patch.files.map((file: any) => file.path).sort()).toEqual([
      "THIRD-PARTY-LICENSES.txt",
      "apps/cloud-worker/package.json",
      "apps/cloud-worker/src/__tests__/package.test.ts",
      "apps/cloud-worker/src/agents.ts",
      "package.json",
      "pnpm-lock.yaml",
    ]);
    const after = (path: string) =>
      result.patch.files.find((file: any) => file.path === path).after;
    expect(JSON.parse(after("apps/cloud-worker/package.json")).dependencies).toEqual({
      "@anthropic-ai/claude-agent-sdk": "1.0.0",
      "@cursor/sdk": "1.1.0",
      "@openai/codex": "1.0.0",
    });
    expect(after("apps/cloud-worker/src/agents.ts")).toBe(
      'const VERSIONS = { codex: "1.0.0", claude: "1.0.0", cursor: "1.1.0" };\n',
    );
    expect(after("apps/cloud-worker/src/__tests__/package.test.ts")).toContain(
      '"@anthropic-ai/claude-agent-sdk": "1.0.0", "@cursor/sdk": "1.1.0" }',
    );
    expect(readFileSync(join(root, "adapter.ts"), "utf8")).toContain(
      "human implementation",
    );
    expect(git("rev-parse", "HEAD")).toBe(task.head);
    expect(result.report.testedHead).toBeNull();
    expect(
      result.report.gates.find((gate: any) => gate.name === "surface-review")
        .status,
    ).toBe("failed");
    expect(commands[0]).toEqual([
      "pnpm",
      "install",
      "--lockfile-only",
      "--ignore-scripts",
    ]);
  });
  it.each(["claude", "codex", "cursor"] as const)("requires the candidate's macOS license inventory for %s", async (provider) => {
    const { root, task } = checkout(provider);
    const inspect = vi.fn(async () => []);
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0", packages[provider]));
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"),
          `${license(provider, "1.0.0")}${packages[provider]}@1.1.0\n`);
    };
    await expect(prepareUpdate(task, { root, execute, inspect })).rejects.toThrow(
      "candidate's macOS release license inventory",
    );
    expect(inspect).not.toHaveBeenCalled();
  });
  it.each([
    ["claude", "@anthropic-ai/claude-agent-sdk-darwin-arm64@1.1.0"],
    ["codex", "@openai/codex@1.1.0-darwin-arm64"],
    ["cursor", "@cursor/sdk-darwin-arm64@1.1.0"],
  ] as const)("accepts the exact macOS release package identity for %s", async (provider, packageIdentity) => {
    const { root, task } = checkout(provider);
    const inventory = `fixture license inventory\n${packageIdentity}\n`;
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0", packages[provider]));
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), inventory);
    };
    const result = await prepareUpdate(task, { root, execute, inspect: async () => [] });
    expect(result.status).toBe("prepared");
    expect(result.patch.files.find((file: any) => file.path === "THIRD-PARTY-LICENSES.txt")?.after)
      .toBe(inventory);
  });
  it("refuses a dirty tree before touching the manifest", async () => {
    const { root, task } = checkout();
    writeFileSync(join(root, "adapter.ts"), "uncommitted work");
    await expect(prepareUpdate(task, { root })).rejects.toThrow(
      "clean working tree",
    );
    expect(readFileSync(join(root, "package.json"), "utf8")).toContain("1.0.0");
  });
  it("prepares evidence for acknowledging regeneration when the managed files are already current", async () => {
    const { root, git, task: original } = checkout();
    const { id: _id, ...base } = original;
    const identity = {
      ...base,
      version: base.from,
      regenerate: true,
      lastBotCommit: base.head,
    };
    const task = { ...identity, id: hash(identity) };
    const execute = vi.fn();
    const inspect = vi.fn(async () => []);
    const result = await prepareUpdate(task, { root, execute, inspect });
    expect(result.status).toBe("unchanged");
    expect(result.patch).toMatchObject({
      taskId: task.id,
      head: task.head,
      files: [],
    });
    expect(inspect).toHaveBeenCalledWith({ root, base: task.main });
    expect(result.report.testedHead).toBeNull();
    expect(result.report.gates).toContainEqual({
      name: "mechanical-preparation",
      status: "passed",
      exitCode: 0,
    });
    expect(execute).toHaveBeenCalledWith(
      "pnpm",
      ["install", "--frozen-lockfile", "--ignore-scripts"],
      root,
    );
    expect(git("status", "--porcelain")).toBe("");
    expect(git("rev-parse", "HEAD")).toBe(task.head);
  });
  it("does not overwrite a manual generated-file edit on the PR", () => {
    const { root, git, task } = checkout();
    writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), "manual legal fix");
    git("add", ".");
    git("commit", "-m", "manual generated-file fix");
    expect(() =>
      checkManualEdits(root, { ...task, head: git("rev-parse", "HEAD") }),
    ).toThrow("maintainer changed");
  });
  it("refuses a generator that changes an unrelated source file", async () => {
    const { root, task } = checkout();
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0"));
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "adapter.ts"), "unwanted change");
    };
    await expect(
      prepareUpdate(task, { root, execute, inspect: async () => [] }),
    ).rejects.toThrow("outside its declared ownership");
  });
  it("does not pass provider, App, deployment or Actions credentials to generators", () => {
    const env = cleanProcessEnv({
      PATH: "/fixture/bin",
      GH_TOKEN: "fixture",
      CURSOR_API_KEY: "fixture",
      ACTIONS_RUNTIME_TOKEN: "fixture",
      ZEROS_AGENT_GITHUB_APP_B64: "fixture",
      NODE_OPTIONS: "--import=untrusted",
    });
    expect(env).toEqual({
      PATH: "/fixture/bin",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
    });
  });

  it("moves every Codex cloud worker pin in the same prepared patch", async () => {
    const { root, task } = checkout("codex");
    const lockInputs: string[] = [];
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only")) {
        if (args[0] !== "--dir")
          lockInputs.push(readFileSync(join(root, "apps/cloud-worker/package.json"), "utf8"));
        writeLock(root, args, lock("1.1.0", packages.codex));
      }
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), license("codex", "1.1.0"));
    };
    const result = await prepareUpdate(task, { root, execute, inspect: async () => [] });
    expect(lockInputs).toEqual([workerFiles("1.1.0")["apps/cloud-worker/package.json"]]);
    const after = Object.fromEntries(
      result.patch.files.map((file: any) => [file.path, file.after]),
    );
    expect(Object.keys(after).sort()).toEqual(
      [
        "THIRD-PARTY-LICENSES.txt",
        "package.json",
        "pnpm-lock.yaml",
        "apps/control-plane/pnpm-lock.yaml",
        ...Object.keys(workerFiles("1.1.0")),
      ].sort(),
    );
    for (const [file, text] of Object.entries(workerFiles("1.1.0")))
      expect(after[file], file).toBe(text);
    expect(after["apps/control-plane/pnpm-lock.yaml"]).toBe(keeperLock("1.1.0"));
  });
  it("refuses a Codex bump that leaves the control-plane lockfile behind", async () => {
    const { root, task } = checkout("codex");
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only") && args[0] !== "--dir")
        writeFileSync(join(root, "pnpm-lock.yaml"), lock("1.1.0", packages.codex));
    };
    await expect(prepareUpdate(task, { root, execute, inspect: async () => [] }))
      .rejects.toThrow("Lockfile runtime pin is not exact");
  });
  it("refuses a Codex lockfile that leaves the cloud worker importer behind", async () => {
    const { root, task } = checkout("codex");
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0", packages.codex, "1.0.0"));
    };
    await expect(prepareUpdate(task, { root, execute, inspect: async () => [] }))
      .rejects.toThrow("cloud worker");
  });
  it.each([
    ["a different version", (text: string) => text.replace('codex: "1.0.0"', 'codex: "0.9.0"')],
    ["a range", (text: string) => text.replace('codex: "1.0.0"', 'codex: "^1.0.0"')],
    ["a missing site", (text: string) => text.replace("const VERSIONS", "const RUNTIMES")],
    ["a duplicated site", (text: string) => text + text],
  ])("refuses a Codex bump when a cloud worker pin has %s", async (_, edit) => {
    const { root, git, task: original } = checkout("codex");
    const file = join(root, "apps/cloud-worker/src/agents.ts");
    writeFileSync(file, edit(readFileSync(file, "utf8")));
    git("add", ".");
    git("commit", "-m", "worker drift");
    const { id: _id, ...base } = original;
    const identity = { ...base, head: git("rev-parse", "HEAD"), lastBotCommit: null };
    const task = { ...identity, id: hash(identity) };
    const execute = vi.fn();
    await expect(prepareUpdate(task, { root, execute, inspect: async () => [] }))
      .rejects.toThrow("apps/cloud-worker/src/agents.ts");
    expect(execute).not.toHaveBeenCalled();
    expect(git("status", "--porcelain")).toBe("");
  });
  it("leaves the cloud worker to maintainers for Claude", async () => {
    const { root, task } = checkout("claude");
    const execute = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(root, args, lock("1.1.0", packages.claude));
      if (args[0] === "scripts/generate-third-party-licenses.mjs")
        writeFileSync(join(root, "THIRD-PARTY-LICENSES.txt"), license("claude", "1.1.0"));
    };
    const result = await prepareUpdate(task, { root, execute, inspect: async () => [] });
    expect(result.patch.files.map((file: any) => file.path)).toEqual([
      "THIRD-PARTY-LICENSES.txt",
      "package.json",
      "pnpm-lock.yaml",
    ]);
    const { root: other, task: otherTask } = checkout("claude");
    const touch = (_: string, args: string[]) => {
      if (args.includes("--lockfile-only"))
        writeLock(other, args, lock("1.1.0", packages.claude));
      if (args[0] === "scripts/generate-third-party-licenses.mjs") {
        writeFileSync(join(other, "THIRD-PARTY-LICENSES.txt"), license("claude", "1.1.0"));
        writeFileSync(join(other, "apps/cloud-worker/src/agents.ts"), "changed");
      }
    };
    await expect(prepareUpdate(otherTask, { root: other, execute: touch, inspect: async () => [] }))
      .rejects.toThrow("outside its declared ownership");
  });
  it("lets maintainers edit cloud worker sources but not the Codex pin they carry", () => {
    const { root, git, task } = checkout("codex");
    const agents = join(root, "apps/cloud-worker/src/agents.ts");
    writeFileSync(agents, `${readFileSync(agents, "utf8")}export const feature = true;\n`);
    const manifest = join(root, "apps/cloud-worker/package.json");
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"name"', '"private": true,\n  "name"'));
    git("add", ".");
    git("commit", "-m", "worker integration");
    expect(() => checkManualEdits(root, { ...task, head: git("rev-parse", "HEAD") })).not.toThrow();
    const driver = join(root, "apps/cloud-worker/src/drivers/codex/driver.ts");
    writeFileSync(driver, readFileSync(driver, "utf8").replace('"1.0.0"', '"1.0.1"'));
    git("add", ".");
    git("commit", "-m", "manual worker pin");
    expect(() => checkManualEdits(root, { ...task, head: git("rev-parse", "HEAD") }))
      .toThrow("selected runtime pin");
  });
  it("accepts a maintainer aligning a lagging cloud worker with the selected Codex pin", () => {
    const { root, git, task } = checkout("codex");
    writeFiles(root, workerFiles("0.9.0"));
    git("add", ".");
    git("commit", "-m", "older bot commit left the worker behind");
    const lastBotCommit = git("rev-parse", "HEAD");
    writeFiles(root, workerFiles("1.0.0"));
    git("add", ".");
    git("commit", "-m", "align the worker by hand");
    expect(() =>
      checkManualEdits(root, { ...task, lastBotCommit, head: git("rev-parse", "HEAD") }),
    ).not.toThrow();
  });
});
