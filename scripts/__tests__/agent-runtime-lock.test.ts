import { dump } from "js-yaml";
import { describe, expect, it } from "vitest";
import { validateLockChange } from "../agent-runtime/patch.mjs";

const task = { provider: "cursor", from: "1.0.0", version: "1.1.0" };
function graph(version: string, worker = version, name = "@cursor/sdk") {
  return {
    lockfileVersion: "9.0",
    settings: { autoInstallPeers: true },
    importers: {
      ".": {
        dependencies: {
          [name]: { specifier: version, version },
          other: { specifier: "2.0.0", version: "2.0.0" },
        },
      },
      "apps/cloud-worker": {
        dependencies: { [name]: { specifier: worker, version: worker } },
      },
    },
    packages: {
      [`${name}@${version}`]: {
        resolution: { integrity: `fixture-${version}` },
      },
      "shared@1.0.0": { resolution: { integrity: "fixture-shared" } },
      "other@2.0.0": { resolution: { integrity: "fixture-other" } },
    },
    snapshots: {
      [`${name}@${version}`]: { dependencies: { shared: "1.0.0" } },
      "shared@1.0.0": {},
      "other@2.0.0": {},
    },
  };
}

describe("runtime lockfile dependency ownership", () => {
  it("accepts only the selected version and its added/removed dependency closure", () => {
    const before = graph("1.0.0"),
      after = graph("1.1.0");
    expect(() =>
      validateLockChange(dump(before), dump(after), task),
    ).not.toThrow();
    after.snapshots["@cursor/sdk@1.1.0"].optionalDependencies = {
      "cursor-linux": "1.1.0",
    };
    after.snapshots["cursor-linux@1.1.0"] = {};
    after.packages["cursor-linux@1.1.0"] = {
      resolution: { integrity: "fixture-linux" },
    };
    expect(() =>
      validateLockChange(dump(before), dump(after), task),
    ).not.toThrow();
  });

  it.each([
    "unrelated-addition",
    "shared-integrity",
    "unrelated-removal",
    "settings",
    "workspace-importer",
  ])("rejects %s changes even when the selected pin is valid", (change) => {
    const before = graph("1.0.0"),
      after: any = graph("1.1.0");
    if (change === "unrelated-addition") after.packages["injected@1.0.0"] = {};
    if (change === "shared-integrity")
      after.packages["shared@1.0.0"].resolution.integrity = "rewritten";
    if (change === "unrelated-removal") delete after.snapshots["other@2.0.0"];
    if (change === "settings") after.settings.autoInstallPeers = false;
    if (change === "workspace-importer")
      after.importers["apps/control-plane"] = {
        dependencies: { "@openai/codex": { version: "99.0.0" } },
      };
    expect(() => validateLockChange(dump(before), dump(after), task)).toThrow();
  });
});

const codexTask = { provider: "codex", from: "1.0.0", version: "1.1.0" };
function codexGraph(root: string, worker = root) {
  return {
    lockfileVersion: "9.0",
    importers: {
      ".": {
        dependencies: { "@openai/codex": { specifier: root, version: root } },
      },
      "apps/cloud-worker": {
        dependencies: {
          "@cursor/sdk": { specifier: "2.0.0", version: "2.0.0" },
          "@openai/codex": { specifier: worker, version: worker },
        },
      },
      "apps/control-plane": {
        dependencies: {
          "@openai/codex": { specifier: "0.9.0", version: "0.9.0" },
        },
      },
    },
    packages: {
      [`@openai/codex@${root}`]: {
        resolution: { integrity: `fixture-${root}` },
      },
      "@openai/codex@0.9.0": { resolution: { integrity: "fixture-keeper" } },
      "@cursor/sdk@2.0.0": { resolution: { integrity: "fixture-cursor" } },
    },
    snapshots: {
      [`@openai/codex@${root}`]: {},
      "@openai/codex@0.9.0": {},
      "@cursor/sdk@2.0.0": {},
    },
  };
}

describe("Codex cloud worker lockfile pin", () => {
  it("accepts the cloud worker importer moving to the same exact Codex pin", () => {
    expect(() =>
      validateLockChange(
        dump(codexGraph("1.0.0")),
        dump(codexGraph("1.1.0")),
        codexTask,
      ),
    ).not.toThrow();
  });

  it("rejects a Codex bump that leaves the cloud worker importer behind", () => {
    expect(() =>
      validateLockChange(
        dump(codexGraph("1.0.0")),
        dump(codexGraph("1.1.0", "1.0.0")),
        codexTask,
      ),
    ).toThrow("cloud worker");
  });

  it.each(["worker-other-dependency", "keeper-codex", "worker-range"])(
    "rejects %s changes alongside the Codex bump",
    (change) => {
      const after: any = codexGraph("1.1.0");
      const worker = after.importers["apps/cloud-worker"].dependencies;
      if (change === "worker-other-dependency")
        worker["@cursor/sdk"] = { specifier: "2.0.1", version: "2.0.1" };
      if (change === "keeper-codex")
        after.importers["apps/control-plane"].dependencies["@openai/codex"] = {
          specifier: "1.1.0",
          version: "1.1.0",
        };
      if (change === "worker-range")
        worker["@openai/codex"] = { specifier: "^1.1.0", version: "1.1.0" };
      expect(() =>
        validateLockChange(dump(codexGraph("1.0.0")), dump(after), codexTask),
      ).toThrow();
    },
  );

  it("keeps the cloud worker importer immutable for other providers", () => {
    const claude = "@anthropic-ai/claude-agent-sdk";
    expect(() =>
      validateLockChange(
        dump(graph("1.0.0", "1.0.0", claude)),
        dump(graph("1.1.0", "1.1.0", claude)),
        { provider: "claude", from: "1.0.0", version: "1.1.0" },
      ),
    ).toThrow("workspace importer");
  });
});

describe("Cursor cloud worker lockfile pin", () => {
  it("rejects a Cursor bump that leaves the cloud worker importer behind", () => {
    expect(() =>
      validateLockChange(
        dump(graph("1.0.0")),
        dump(graph("1.1.0", "1.0.0")),
        task,
      ),
    ).toThrow("cloud worker");
  });

  it("rejects a range in the cloud worker importer", () => {
    const after: any = graph("1.1.0");
    after.importers["apps/cloud-worker"].dependencies["@cursor/sdk"].specifier =
      "^1.1.0";
    expect(() =>
      validateLockChange(dump(graph("1.0.0")), dump(after), task),
    ).toThrow("cloud worker");
  });
});
