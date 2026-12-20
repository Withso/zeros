import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { electronCloudCommand } from "../electron-cloud.mjs";

const SHA = "a".repeat(64);

describe("pnpm electron:cloud", () => {
  it("publishes the Zeros Dev entry point without a retired command alias", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(scripts["electron:cloud"]).toBe("node scripts/electron-cloud.mjs");
    expect(scripts).not.toHaveProperty("cloud:local");
  });
  it("maps each mode to the local Dev launcher with this branch's runtime pin", () => {
    expect(electronCloudCommand([], { ZEROS_CLOUD_V2_RUNTIME_SHA256: SHA })).toEqual({ action: "start", args: [], runtime: SHA });
    // Zeros Dev is backend-only; --headless remains accepted for older hooks and scripts.
    expect(electronCloudCommand(["--headless"], {}, SHA)).toEqual({ action: "start", args: [], runtime: SHA });
    expect(electronCloudCommand(["--headless", "--run-only"], {}, SHA)).toEqual({ action: "start", args: ["--run-only"], runtime: SHA });
    expect(electronCloudCommand(["--runtime", SHA, "--run-only"], {})).toEqual({ action: "start", args: ["--run-only"], runtime: SHA });
    // Stopping, inspecting and resetting never need a runtime.
    expect(electronCloudCommand(["--stop"], {})).toEqual({ action: "stop", args: [], runtime: undefined });
    expect(electronCloudCommand(["--doctor"], {})).toEqual({ action: "doctor", args: [], runtime: undefined });
    expect(electronCloudCommand(["--reset"], {})).toEqual({ action: "archive", args: [], runtime: undefined });
    expect(electronCloudCommand(["--reset", "--yes"], {})).toEqual({ action: "archive", args: ["--yes"], runtime: undefined });
    expect(electronCloudCommand(["--seed"], {})).toEqual({ action: "seed", args: [], runtime: undefined });
  });

  it("selects a matching runtime automatically while refusing malformed overrides and flags", () => {
    expect(electronCloudCommand([], {})).toEqual({ action: "start", args: [], runtime: undefined });
    expect(() => electronCloudCommand(["--runtime", "not-a-sha"], {})).toThrow(/runtime/);
    expect(() => electronCloudCommand(["--runtime"], {})).toThrow(/runtime/);
    expect(() => electronCloudCommand(["--watch"], { ZEROS_CLOUD_V2_RUNTIME_SHA256: SHA })).toThrow(/--watch/);
    expect(() => electronCloudCommand(["--stop", "--reset"], {})).toThrow(/one of/);
    // Only a reset accepts --yes.
    expect(() => electronCloudCommand(["--yes"], { ZEROS_CLOUD_V2_RUNTIME_SHA256: SHA })).toThrow(/--yes/);
    expect(() => electronCloudCommand(["--headless", "--stop"], { ZEROS_CLOUD_V2_RUNTIME_SHA256: SHA })).toThrow(/--headless/);
  });

  it("keeps electron:dev an alias of this entry point", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(scripts["electron:dev"]).toBe("node scripts/electron-cloud.mjs");
  });

  it("opens Dev desktops against one preview with --env, independent of the local stack's runtime", () => {
    const preview = { action: "preview", args: ["zd-2/0123456789ab", "--instances", "1"], runtime: undefined };
    expect(electronCloudCommand(["--env", "zd-2/0123456789ab"], { ZEROS_CLOUD_V2_RUNTIME_SHA256: SHA })).toEqual(preview);
    expect(electronCloudCommand(["--env", "zd-ab12cd34/ffffffffffff", "--instances", "4"], {}))
      .toEqual({ action: "preview", args: ["zd-ab12cd34/ffffffffffff", "--instances", "4"], runtime: undefined });
    expect(electronCloudCommand(["--instances", "2", "--env", "zd-2/0123456789ab"], {}))
      .toEqual({ ...preview, args: ["zd-2/0123456789ab", "--instances", "2"] });
    expect(electronCloudCommand(["--env", "zd-ab12cd34/0123456789ab", "--fixture", "b,a", "--instances", "2"], {}))
      .toEqual({ action: "preview", args: ["zd-ab12cd34/0123456789ab", "--instances", "2", "--fixture", "b,a"], runtime: undefined });
  });

  it.each([
    [["--env"], /<slot>\/<lease>/],
    [["--env", "zd-0/0123456789ab"], /<slot>\/<lease>/],
    [["--env", "https://dev-api.zeros.build/p/zd-2/0123456789ab"], /<slot>\/<lease>/],
    [["--env", "zd-2/0123456789ab", "--instances"], /1 to 4/],
    [["--env", "zd-2/0123456789ab", "--instances", "0"], /1 to 4/],
    [["--env", "zd-2/0123456789ab", "--instances", "5"], /1 to 4/],
    [["--env", "zd-2/0123456789ab", "--instances", "02"], /1 to 4/],
    [["--env", "zd-2/0123456789ab", "--instances", "1", "--instances", "2"], /--instances/],
    [["--env", "zd-2/0123456789ab", "--env", "zd-3/0123456789ab"], /--env/],
    [["--env", "zd-2/0123456789ab", "--run-only"], /--run-only/],
    [["--env", "zd-2/0123456789ab", "--stop"], /--stop/],
    [["--env", "zd-2/0123456789ab", "--runtime", SHA], /--runtime/],
    [["--instances", "2"], /needs --env/],
    [["--env", "zd-ab12cd34/0123456789ab", "--fixture", "a,b"], /one fixture from a to f per copy/],
    [["--env", "zd-ab12cd34/0123456789ab", "--instances", "2", "--fixture", "a"], /one fixture from a to f per copy/],
    [["--env", "zd-ab12cd34/0123456789ab", "--fixture", "g"], /one fixture from a to f per copy/],
    [["--env", "zd-ab12cd34/0123456789ab", "--fixture"], /one fixture from a to f per copy/],
    [["--env", "zd-ab12cd34/0123456789ab", "--fixture", "a", "--fixture", "a"], /--fixture/],
    [["--env", "zd-2/0123456789ab", "--fixture", "a"], /on-demand preview/],
    [["--run-only", "--instances", "2"], /needs --env/],
  ])("refuses %j", (argv, message) => {
    expect(() => electronCloudCommand(argv, {})).toThrow(message);
  });
});
