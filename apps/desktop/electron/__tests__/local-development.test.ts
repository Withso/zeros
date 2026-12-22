import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import vm from "node:vm";
import { transformSync } from "esbuild";
import { assertLocalAdmission, assertLocalOverrideIsolated } from "../storage-identity";
import { assertInstalledDevProfile } from "../../shared/installed-dev-profile";
import { CHANNELS, isChannel } from "../../src/engine/runtime";
// @ts-expect-error The Node launcher is JavaScript; exercise its real boot environment.
import { localEnvironment } from "../../../../scripts/electron-local.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("native Local development admission", () => {
  function initializeIdentity(local: boolean, env: Record<string, string | undefined>, baked = "", installed = false) {
    const source = fs.readFileSync("apps/desktop/electron/main.ts", "utf8");
    // Include the earlier environment authority, not only the sharing condition.
    const start = source.indexOf("const explicitDevEnv =");
    const end = source.indexOf('// Chromium cache', start);
    const sharedRoot = local ? "/data/com.zeros.local" : `/data/com.zeros.${env.ZEROS_CHANNEL}`;
    vm.runInNewContext(transformSync(source.slice(start, end), { loader: "ts" }).code, {
      IS_DEV: !installed && env.ZEROS_CHANNEL === "dev", IS_LOCAL_DEVELOPMENT: local,
      installedDevProfile: () => installed,
      assertInstalledDevProfile: () => assertInstalledDevProfile(env),
      INSTANCE_NAME: "Fixture", INSTANCE_LABEL: "Fixture", INSTANCE_SLUG: env.ZEROS_INSTANCE ?? "",
      __ZEROS_CHANNEL_BAKED__: baked,
      assertLocalAdmission, assertLocalOverrideIsolated,
      realProfileRoots: () => ({ profileRoots: ["/data/com.zeros", "/data/com.zeros.alpha", "/data/com.zeros.dev", "/data/com.zeros.local"], appData: "/data" }),
      process: { env },
      isChannel,
      CHANNELS,
      seedCloudWorkspaceDesktopCapabilityEnvironment() {}, migrateElectronIdentity() {},
      zerosDataDir: () => `${sharedRoot}.${env.ZEROS_INSTANCE ?? "fixture"}`,
      zerosChannelDataDir: () => sharedRoot,
      app: { getPath: () => "/data", setName() {}, setPath() {} },
    });
    return env;
  }

  it("keeps the installed Dev profile out of the shared checkout login store", () => {
    const env = initializeIdentity(false, { ZEROS_SHARED_SECRETS_DIR: "/inherited" }, "dev", true);
    expect(env.ZEROS_CHANNEL).toBe("dev");
    expect(env.ZEROS_ISOLATE).toBe("1");
    expect(env.ZEROS_SHARED_SECRETS_DIR).toBeUndefined();
    for (const channel of ["stable", "alpha"]) {
      expect(() => initializeIdentity(false, { ZEROS_CHANNEL: channel }, "dev", true)).toThrow(/Dev profile/);
    }
  });

  it.each([false, true])("shares the channel secret store across checkouts (local=%s)", (local) => {
    for (const slug of ["0123456789abcdef", "fedcba9876543210"]) {
      const env = local ? localEnvironment({
        identity: { slug, name: "Fixture" }, vitePort: 6400, engineBase: 31000, environment: {},
      }) : { ZEROS_CHANNEL: "dev", ZEROS_INSTANCE: slug };
      expect(initializeIdentity(local, env).ZEROS_SHARED_SECRETS_DIR).toBe(
        local ? "/data/com.zeros.local" : "/data/com.zeros.dev",
      );
    }
  });

  it.each([undefined, "0", "1"])("clears inherited hosted secrets and honors explicit Local isolation %s", (isolate) => {
    const env = localEnvironment({
      identity: { slug: "0123456789abcdef", name: "Fixture" }, vitePort: 6400, engineBase: 31000,
      environment: { ZEROS_ISOLATE: isolate },
    });
    // Main is also authoritative for direct launches that bypass the launcher.
    env.ZEROS_SHARED_SECRETS_DIR = "/data/com.zeros.dev";
    initializeIdentity(true, env);
    expect(env.ZEROS_ISOLATE).toBe(isolate);
    expect(env.ZEROS_SHARED_SECRETS_DIR).toBe(isolate === "1" ? undefined : "/data/com.zeros.local");
  });

  it("refuses a retired beta channel at boot like any unknown channel", () => {
    expect(() => initializeIdentity(false, { ZEROS_CHANNEL: "beta" })).toThrow(/not a known channel/);
  });

  // Final review: installed builds keep main's channel precedence; only a
  // non-empty unknown bake is refused, before any storage is selected.
  it("refuses a non-empty unknown bake, and otherwise keeps main's env-then-bake precedence", () => {
    for (const env of [{}, { ZEROS_CHANNEL: "stable" }])
      expect(() => initializeIdentity(false, { ...env }, "beta")).toThrow(/baked channel "beta"/);
    expect(initializeIdentity(false, {}, "alpha").ZEROS_CHANNEL).toBe("alpha");
    expect(initializeIdentity(false, { ZEROS_CHANNEL: "dev" }, "alpha").ZEROS_CHANNEL).toBe("dev");
    expect(initializeIdentity(false, {}, "").ZEROS_CHANNEL).toBe("stable");
  });

  it("admits account-free Local only on a checkout id; hosted development keeps main's identities", () => {
    const local = (slug: string) => localEnvironment({ identity: { slug, name: "Fixture" }, vitePort: 6400, engineBase: 31000, environment: {} });
    expect(() => initializeIdentity(true, local("0123456789abcdef"))).not.toThrow();
    for (const slug of ["alpha", "default", "feature-x"])
      expect(() => initializeIdentity(true, local(slug)), slug).toThrow(/checkout's own instance/);
    for (const instance of ["0123456789abcdef", "alpha", "feature-x"])
      expect(() => initializeIdentity(false, { ZEROS_CHANNEL: "dev", ZEROS_INSTANCE: instance }), instance).not.toThrow();
  });

  it("refuses a Local ZEROS_DATA_DIR inside a real profile, and leaves hosted and installed overrides as main has them", () => {
    const local = localEnvironment({ identity: { slug: "0123456789abcdef", name: "Fixture" }, vitePort: 6400, engineBase: 31000, environment: {} });
    for (const dataDir of ["/data/com.zeros.alpha/sub", "/data/com.zeros.dev", "/data/com.zeros.local/instances/0123456789abcdef"])
      expect(() => initializeIdentity(true, { ...local, ZEROS_DATA_DIR: dataDir }), dataDir).toThrow(/ZEROS_DATA_DIR/);
    expect(() => initializeIdentity(true, { ...local, ZEROS_DATA_DIR: "/tmp/fixture" })).not.toThrow();
    expect(() => initializeIdentity(false, { ZEROS_CHANNEL: "dev", ZEROS_DATA_DIR: "/data/com.zeros/sub" })).not.toThrow();
    expect(() => initializeIdentity(false, { ZEROS_DATA_DIR: "/data/com.zeros/sub" }, "stable")).not.toThrow();
  });

  it.each(["alpha", "stable"])("never shares a development store with %s", (channel) => {
    const env = initializeIdentity(false, { ZEROS_CHANNEL: channel, ZEROS_LOCAL_DEVELOPMENT: "1" });
    expect(env.ZEROS_SHARED_SECRETS_DIR).toBeUndefined();
    expect(env.ZEROS_LOCAL_DEVELOPMENT).toBeUndefined();
  });

  it.each([
    [true, "1", "dev", true],
    [true, undefined, "dev", false],
    [true, "true", "dev", false],
    [false, "1", "dev", false],
    [false, "1", "alpha", false],
    [false, "1", "stable", false],
    [true, "1", "alpha", false],
  ])(
    "defaultApp=%s request=%s channel=%s admits=%s",
    async (defaultApp, request, channel, expected) => {
      vi.stubGlobal("process", { ...process, defaultApp });
      vi.stubGlobal("__ZEROS_LOCAL_DEVELOPMENT_BUILD__", true);
      vi.stubGlobal("__ZEROS_CHANNEL_BAKED__", "dev");
      vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", request);
      vi.stubEnv("ZEROS_CHANNEL", channel);
      const mode = await import("../runtime-mode");
      expect(mode.IS_LOCAL_DEVELOPMENT).toBe(expected);
    },
  );

  it.each([true, false])(
    "checks request/build agreement (packaged=%s) before data initialization",
    async (packaged) => {
      for (const bakedLocal of [true, false]) {
        for (const request of ["1", undefined]) {
          for (const channel of [
            undefined,
            "",
            "dev",
            "alpha",
            "stable",
          ]) {
            for (const bakedChannel of ["", "dev", "alpha", "stable"]) {
              vi.resetModules();
              vi.stubGlobal("process", { ...process, defaultApp: !packaged });
              vi.stubGlobal("__ZEROS_LOCAL_DEVELOPMENT_BUILD__", bakedLocal);
              vi.stubGlobal("__ZEROS_CHANNEL_BAKED__", bakedChannel);
              vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", request);
              vi.stubEnv("ZEROS_CHANNEL", channel);
              const requested =
                !packaged &&
                request === "1" &&
                channel === "dev" &&
                ["", "dev"].includes(bakedChannel);
              const mode = await import("../runtime-mode");
              expect(mode.IS_LOCAL_DEVELOPMENT).toBe(requested && bakedLocal);
              expect(Boolean(mode.LOCAL_DEVELOPMENT_BUILD_ERROR)).toBe(
                !packaged && requested !== bakedLocal,
              );
              if (mode.IS_LOCAL_DEVELOPMENT) {
                vi.stubEnv("ZEROS_DEV", "1");
                const engine = await import("../../src/engine/runtime");
                expect(engine.isLocalDevelopmentRuntime()).toBe(true);
              }
            }
          }
        }
      }
    },
  );

  it("bakes an explicit Local marker independently from the release channel", async () => {
    for (const local of ["1", undefined]) {
      vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", local);
      vi.resetModules();
      const config = (await import("../tsup.config")).default as {
        define?: Record<string, string>;
      };
      expect(config.define?.__ZEROS_LOCAL_DEVELOPMENT_BUILD__).toBe(
        JSON.stringify(local === "1"),
      );
    }
  });

  it.each([
    [false, "Zeros Local"],
    [true, "Zeros Dev"],
  ])(
    "exits main on a rebuilt %s mode before any data work",
    async (requested, buildName) => {
      vi.stubGlobal("process", { ...process, defaultApp: true });
      vi.stubGlobal("__ZEROS_LOCAL_DEVELOPMENT_BUILD__", !requested);
      vi.stubGlobal("__ZEROS_CHANNEL_BAKED__", "dev");
      vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", requested ? "1" : undefined);
      vi.stubEnv("ZEROS_CHANNEL", "dev");
      const mode = await import("../runtime-mode");
      const source = fs.readFileSync("apps/desktop/electron/main.ts", "utf8");
      const prefix = source.slice(
        0,
        source.indexOf("import { hydrateShellPath }"),
      );
      const exit = vi.fn(() => {
        throw new Error("exit");
      });
      const data = vi.fn();
      expect(mode.LOCAL_DEVELOPMENT_BUILD_ERROR).toContain(buildName);
      expect(mode.LOCAL_DEVELOPMENT_BUILD_ERROR).toContain(
        "stop the other launcher and relaunch",
      );
      expect(() =>
        vm.runInNewContext(
          transformSync(prefix, { loader: "ts", format: "cjs" }).code +
            "\ndata();",
          {
            require: () => mode,
            process: { exit },
            console: { error: vi.fn() },
            data,
          },
        ),
      ).toThrow("exit");
      expect(exit).toHaveBeenCalledWith(1);
      expect(data).not.toHaveBeenCalled();
      expect(prefix).toContain("LOCAL_DEVELOPMENT_BUILD_ERROR");
    },
  );
});
