import { build } from "esbuild";
import { expect, it } from "vitest";
import { controllerBuild } from "../controller-build";
import { relayEndpoint } from "../relay-target";

const origin = "https://zeros-relay-staging.example.workers.dev";

it.each(["stable", "alpha", "beta", undefined])("excludes the internal controller on channel %s", channel => {
  expect(controllerBuild(channel, undefined)).toEqual({});
  expect(controllerBuild(channel, undefined, undefined)).toEqual({});
  expect(() => controllerBuild(channel, undefined, undefined, "1")).toThrow();
  expect(() => controllerBuild(channel, "8043")).toThrow();
  expect(() => controllerBuild(channel, undefined, origin)).toThrow();
});

it.each(["0", "65536", "1e3", "-1", "example.org", "127.0.0.1:8888"])("rejects invalid loopback port %s", port => {
  expect(() => controllerBuild("dev", port)).toThrow();
});

it.each([origin.replace("https:", "http:"), origin + "/", origin + "?x=1", "http://127.0.0.1:8787",
  "https://zeros-relay-production.example.workers.dev", "https://example.org", ""])("rejects Relay origin %s", value => {
  expect(() => controllerBuild("dev", undefined, value)).toThrow();
});

it("pins only HTTPS origins the runtime target accepts, never a loopback Relay", () => {
  const accepts = (check: () => unknown) => { try { check(); return true; } catch { return false; } };
  for (const value of [origin, "https://zeros-relay-staging.a-1.workers.dev", origin.replace("https:", "http:"), origin + "/",
    origin + ":443", origin + ":0", "https://ZEROS-relay-staging.example.workers.dev", "https://zeros-relay-staging.workers.dev",
    "https://zeros-relay-staging.example.workers.dev.example.org", "http://127.0.0.1:8787", ""])
    expect(accepts(() => controllerBuild("dev", undefined, value)), value)
      .toBe(value.startsWith("https://") && accepts(() => relayEndpoint({ account: { origin: value } })));
});

it("pins exactly one Relay at compile time", () => {
  expect(() => controllerBuild("dev", "8765", origin)).toThrow();
  expect(controllerBuild("dev", "8765").define).toEqual({ __ZEROS_INTERNAL_RELAY_TARGET__: '{"port":8765}' });
  expect(controllerBuild("dev", undefined, origin).define).toEqual({
    __ZEROS_INTERNAL_RELAY_TARGET__: JSON.stringify({ account: { origin } }),
  });
});

it("rejects conflicting or malformed direct host settings", () => {
  expect(() => controllerBuild("dev", undefined, undefined, "yes")).toThrow();
  expect(() => controllerBuild("dev", "8765", undefined, "1")).toThrow();
  expect(() => controllerBuild("dev", undefined, origin, "1")).toThrow();
});

it("includes only the chosen Dev controller and excludes Relay from direct builds", async () => {
  for (const [port, account, direct] of [
    [undefined, undefined, undefined], ["8765", undefined, undefined], [undefined, origin, undefined], [undefined, undefined, "1"],
  ]) {
    const result = await build({
      entryPoints: ["apps/desktop/electron/main.ts"], bundle: true, write: false, metafile: true,
      platform: "node", packages: "external", format: "cjs", logLevel: "silent",
      ...controllerBuild("dev", port, account, direct),
    });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some(name => name.endsWith("/direct-controller.ts"))).toBe(!!(port ?? account ?? direct));
    expect(inputs.some(name => name.endsWith("/controller-relay.ts"))).toBe(!!(port ?? account));
    expect(inputs.some(name => name.includes("/driver/") || name.includes("/__tests__/"))).toBe(false);
  }
});
