import { build } from "esbuild";
import { expect, it, onTestFinished, vi } from "vitest";
import { appPlace } from "../../../../../scripts/internal-release/place.mjs";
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

const API = "https://api-alpha.zeros.build", RELAY = "https://zeros-relay-alpha.example.workers.dev";
const env = { VITE_CONTROL_PLANE_URL: API, AUTH_AUDIENCE: API, AUTH_DESKTOP_CLIENT_ID: "client_desktop", AUTH_ISSUER: "https://api.workos.com/user_management/client_web", AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_web" };

it("gives Production's app its place in its own release alone, once its Relay has an address", () => {
  const OWN = "https://relay.zeros.build", PRODUCTION = "https://api.zeros.build";
  const SIGN_IN = "https://auth-api.zeros.build", release = { ...env, VITE_CONTROL_PLANE_URL: PRODUCTION, AUTH_AUDIENCE: PRODUCTION, RELEASE_CHANNEL: "production",
    AUTH_ISSUER: SIGN_IN + "/user_management/client_web", AUTH_JWKS_URL: SIGN_IN + "/sso/jwks/client_web" };
  // release.yml names no channel for the app itself.
  for (const channel of [undefined, "", "stable"]) {
    const place = appPlace(channel, release, undefined, OWN)!;
    expect(place).toMatchObject({ place: "production", title: "Zeros", api: PRODUCTION, relay: OWN });
    expect(controllerBuild(channel, undefined, undefined, undefined, place).define).toEqual({ __ZEROS_INTERNAL_RELAY_TARGET__: JSON.stringify({ account: { origin: OWN } }), __ZEROS_CLI_PLACE__: JSON.stringify(place) });
    expect(() => controllerBuild("alpha", undefined, undefined, undefined, place)).toThrow();
    expect(() => controllerBuild("dev", undefined, undefined, undefined, place)).toThrow();
    // Anybody's own build of that channel, and one from before the address.
    expect(appPlace(channel, { ...release, RELEASE_CHANNEL: undefined }, undefined, OWN)).toBeNull();
    expect(appPlace(channel, release, undefined, "")).toBeNull();
    expect(() => appPlace(channel, { ...release, VITE_CONTROL_PLANE_URL: API }, undefined, OWN)).toThrow();
    expect(() => appPlace(channel, release, undefined, RELAY)).toThrow("no address");
  }
  for (const channel of ["dev", "beta", "production"]) expect(appPlace(channel, release, undefined, OWN)).toBeNull();
  // As the repository has it: the address that Production's Relay is put up at.
  expect(appPlace(undefined, release)).toMatchObject({ relay: OWN });
});

it("turns Alpha's app on by the repository's own files alone, and no other channel", () => {
  for (const channel of ["stable", "production", "beta", "dev", "", undefined]) expect(appPlace(channel, env, true, RELAY)).toBeNull();
  expect(appPlace("alpha", { ...env, ZEROS_PACKAGE_CHANNEL: "alpha", ZEROS_INTERNAL_RELAY_ORIGIN: RELAY }, false, RELAY)).toBeNull();
  const place = appPlace("alpha", env, true, RELAY)!;
  expect(place).toMatchObject({ place: "alpha", api: API, relay: RELAY });
  // Without an address, or with another server's sign-in, the build ends.
  expect(() => appPlace("alpha", env, true, "")).toThrow("no address");
  expect(() => appPlace("alpha", { ...env, VITE_CONTROL_PLANE_URL: "https://api.zeros.build" }, true, RELAY)).toThrow();
  for (const [port, origin, direct] of [["8787", undefined, undefined], [undefined, RELAY, undefined], [undefined, undefined, "1"]]) expect(() => controllerBuild("alpha", port, origin, direct, place)).toThrow();
  for (const channel of ["dev", "stable", undefined]) expect(() => controllerBuild(channel, undefined, undefined, undefined, place)).toThrow();
});

it("gives Alpha's app the real controller, at its own Relay and no other, and nothing that serves this Mac", async () => {
  const place = appPlace("alpha", env, true, RELAY)!, built = controllerBuild("alpha", undefined, undefined, undefined, place);
  expect(built.define).toEqual({ __ZEROS_INTERNAL_RELAY_TARGET__: JSON.stringify({ account: { origin: RELAY } }), __ZEROS_CLI_PLACE__: JSON.stringify(place) });
  const { metafile } = await build({ entryPoints: ["apps/desktop/electron/main.ts"], bundle: true, write: false, metafile: true, platform: "node", packages: "external", format: "cjs", logLevel: "silent", ...built });
  const inputs = Object.keys(metafile.inputs);
  expect(["/dev-controller.ts", "/controller-relay.ts"].every(name => inputs.some(input => input.endsWith(name)))).toBe(true);
  vi.resetModules();
  vi.stubGlobal("__ZEROS_CLI_PLACE__", place);
  onTestFinished(() => { vi.unstubAllGlobals(); vi.resetModules(); });
  const alpha = await import("../relay-target");
  expect(alpha.relayEndpoint({ account: { origin: RELAY } })).toEqual({ environment: "alpha", origin: RELAY });
  expect(() => alpha.relayEndpoint({ account: { origin } })).toThrow();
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
