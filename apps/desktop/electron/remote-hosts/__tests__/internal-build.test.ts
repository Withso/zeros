import { build } from "esbuild";
import { expect, it } from "vitest";
import { controllerBuild } from "../controller-build";

it.each(["stable", "alpha", "beta", undefined])("excludes the internal controller on channel %s", channel => {
  expect(controllerBuild(channel, undefined)).toEqual({});
  expect(() => controllerBuild(channel, "8043")).toThrow();
});

it.each(["0", "65536", "1e3", "-1", "example.org", "127.0.0.1:8888"])("rejects invalid loopback port %s", port => {
  expect(() => controllerBuild("dev", port)).toThrow();
});

it("only an opted-in Dev build reaches the native Relay implementation", async () => {
  for (const port of [undefined, "8765"]) {
    const result = await build({
      entryPoints: ["apps/desktop/electron/main.ts"], bundle: true, write: false, metafile: true,
      platform: "node", packages: "external", format: "cjs", logLevel: "silent",
      ...controllerBuild("dev", port),
    });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some(name => name.endsWith("/controller-relay.ts"))).toBe(!!port);
    expect(inputs.some(name => name.includes("/driver/") || name.includes("/__tests__/"))).toBe(false);
  }
});
