import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schemeForChannel, type Channel } from "../../apps/desktop/src/engine/runtime";
import { packagingPlan } from "../electron-builder-run.mjs";
import { installedDevEngineEnvironment } from "../installed-dev-engine.mjs";
import { PREVIEW_APP_ORIGIN, PREVIEW_API_ORIGIN, PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../dev-preview-profile.mjs";

function sign(channel: Channel, baseScheme = "zeros", signed = false, id = "com.zeros.dev", feed: { yaml: string | null } = { yaml: null }) {
  const commands: string[] = [];
  let scheme = baseScheme;
  const execFileSync = (program: string, args: string[]) => {
    if (program === "codesign") {
      commands.push("sign");
      return;
    }
    const command = args[1]!;
    commands.push(command);
    if (command.startsWith("Set ") && command.includes("CFBundleURLSchemes")) scheme = command.split(" ")[2]!;
    return scheme;
  };
  const hook = {} as { default(context: object): Promise<void> };
  runInNewContext(readFileSync("scripts/electron-after-pack.cjs", "utf8"), {
    exports: hook,
    require: (id: string) => id === "node:path" ? { join } : id === "node:fs"
      ? { readFileSync: () => { if (feed.yaml === null) throw Object.assign(new Error("no such file"), { code: "ENOENT" }); return feed.yaml; }, writeFileSync: (_file: string, yaml: string) => { commands.push("feed"); feed.yaml = yaml; } }
      : { execFileSync },
    process: { env: { ZEROS_CHANNEL: channel, CSC_LINK: signed ? "configured" : "" } },
    console: { log: vi.fn() },
  });
  return hook.default({
    electronPlatformName: "darwin", appOutDir: "/tmp/out", targets: [{ name: channel === "dev" ? "dir" : "zip" }],
    packager: { appInfo: { id, productFilename: channel === "dev" ? "Zeros Dev" : "Zeros" } },
  }).then(() => ({ scheme, commands }));
}

describe("channel-specific Mac packaging", () => {
  it.each(["dev", "alpha", "stable"] as const)("seals the %s callback in the bundle before signing", async channel => {
    const feed = { yaml: channel === "dev" ? null : "updaterCacheDirName: zeros-updater\n" };
    const { scheme, commands } = await sign(channel, "zeros", false, "com.zeros.dev", feed);
    expect(scheme).toBe(schemeForChannel(channel));
    expect(commands.at(-1)).toBe("sign");
    if (channel === "stable") expect(commands).toEqual(["sign"]);
    else expect(commands).toContain(`Set :CFBundleURLTypes:0:CFBundleURLName Zeros ${channel === "dev" ? "Dev" : "Alpha"}`);
  });

  it("gives Alpha its own download folder, so that neither app empties the other's", async () => {
    const stable = "provider: generic\nupdaterCacheDirName: zeros-updater\n", feed = { yaml: stable as string | null };
    const { commands } = await sign("alpha", "zeros", false, "com.zeros.alpha", feed);
    expect(feed.yaml).toBe("provider: generic\nupdaterCacheDirName: zeros-alpha-updater\n");
    expect(commands.indexOf("feed")).toBeLessThan(commands.indexOf("sign"));
    feed.yaml = stable;
    await sign("stable", "zeros", false, "com.zeros", feed);
    expect(feed.yaml).toBe(stable);
    await expect(sign("alpha", "zeros", false, "com.zeros.alpha", { yaml: "updaterCacheDirName: another\n" })).rejects.toThrow(/no known updaterCacheDirName/);
    await expect(sign("alpha")).rejects.toThrow(/is missing/);
  });

  it("refuses unexpected URL registrations and preserves a configured signature", async () => {
    await expect(sign("dev", "zeros-alpha")).rejects.toThrow(/expected base scheme/);
    await expect(sign("dev", "zeros", false, "com.zeros")).rejects.toThrow(/Dev identity/);
    const { scheme, commands } = await sign("dev", "zeros-dev", true);
    expect(scheme).toBe("zeros-dev");
    expect(commands).not.toContain("sign");
  });

  it("does not forward Dev packaging arguments into a release", () => {
    const result = spawnSync(process.execPath, ["scripts/electron-builder-run.mjs", "--dev-dir", "--publish", "always"], {
      env: { PATH: "", ZEROS_CHANNEL: "stable" }, encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ZEROS_CHANNEL=dev");
  });
});

describe("internal Dev Mac directory", () => {
  afterEach(() => vi.unstubAllEnvs());

  const source = { ZEROS_CHANNEL: "dev" };
  const target = "zd-2/0123456789ab";
  const preview = {
    AUTH_PROVIDER: "workos", AUTH_DESKTOP_CLIENT_ID: PREVIEW_DESKTOP_CLIENT_ID,
    AUTH_ISSUER: `https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`,
    AUTH_JWKS_URL: `https://api.workos.com/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`,
    AUTH_AUDIENCE: PREVIEW_API_ORIGIN,
    VITE_CONTROL_PLANE_URL: `${PREVIEW_API_ORIGIN}/p/${target}`, VITE_APP_BASE_URL: PREVIEW_APP_ORIGIN,
  };
  const config = (env: typeof preview) => Response.json({ version: 1, environment: "preview", env });

  it("builds every component as Dev without ambient Local or hosted credentials", async () => {
    const fetchConfig = vi.fn();
    const { env, commands } = await packagingPlan(["--dev-dir"], {
      ...source, VITE_ZEROS_CHANNEL: "stable", ZEROS_LOCAL_DEVELOPMENT: "1",
      VITE_CONTROL_PLANE_URL: "https://api.zeros.build", AUTH_PROVIDER: "workos",
      VITE_APP_BASE_URL: "https://app.zeros.build", ZEROS_DATA_DIR: "/other", CSC_LINK: "signing",
    }, fetchConfig);
    expect(fetchConfig).not.toHaveBeenCalled();
    expect(env).toMatchObject({
      ...source, VITE_ZEROS_CHANNEL: "dev", ZEROS_CLOUD_WORKSPACES_ENABLED: "false",
      VITE_APP_BASE_URL: "https://desktop.invalid", VITE_CONTROL_PLANE_URL: "https://control.invalid",
      ZEROS_INTERNAL_DIRECT_HOSTS: "1",
    });
    for (const key of ["ZEROS_LOCAL_DEVELOPMENT", "ZEROS_DEV", "AUTH_PROVIDER", "ZEROS_DATA_DIR", "CSC_LINK"])
      expect(env).not.toHaveProperty(key);
    expect(commands).toEqual([
      ["build:ripgrep"], ["build:sidecar"], ["electron:compile"], ["build:ui"],
      ["exec", "electron-builder", "--config", "scripts/electron-builder-dev.cjs", "--mac", "--arm64", "--dir", "--publish", "never"],
    ]);
  });

  it("resolves only a directory target and no update feed after inheriting the builder configuration", async () => {
    const fromBuilder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
    const { getConfig, validateConfiguration } = fromBuilder("app-builder-lib/out/util/config/config.js");
    const load = () => getConfig(process.cwd(), "scripts/electron-builder-dev.cjs", null);
    vi.stubEnv("ZEROS_CHANNEL", "stable");
    await expect(load()).rejects.toThrow(/ZEROS_CHANNEL=dev/);
    vi.stubEnv("ZEROS_CHANNEL", "dev");
    const builder = await load();
    await validateConfiguration(builder);
    expect(existsSync(builder.mac.icon)).toBe(true);
    expect(builder).toMatchObject({
      appId: "com.zeros.dev", productName: "Zeros Dev", publish: null,
      directories: { output: ".tmp/dev-desktop" }, mac: { icon: "build/icons/icon-dev.icns", target: "dir" },
      beforePack: "./scripts/electron-before-pack.cjs", afterPack: "./scripts/electron-after-pack.cjs",
    });
  });

  it("uses only the requested lease's public Dev settings and one selected host configuration", async () => {
    const fetchConfig = vi.fn(async () => config(preview));
    const args = ["--dev-dir", "--env", target];
    const relay = { ZEROS_INTERNAL_RELAY_ORIGIN: "https://zeros-relay-staging.example.workers.dev" };
    const { env } = await packagingPlan(args, { ...source, ...relay }, fetchConfig);
    expect(fetchConfig).toHaveBeenCalledWith(`${preview.VITE_CONTROL_PLANE_URL}/auth/desktop/dev-config`, expect.anything());
    expect(env).toMatchObject({ ...source, ...preview, ...relay, ZEROS_CLOUD_WORKSPACES_ENABLED: "true" });
    expect(env).not.toHaveProperty("ZEROS_INTERNAL_DIRECT_HOSTS");
    expect(installedDevEngineEnvironment({ ...env, ZEROS_REQUIRE_ACCOUNT: "0", ZEROS_ACCOUNT_JWT_SECRET: "ignored" }))
      .toEqual({
        ZEROS_CONTROL_PLANE_URL: preview.VITE_CONTROL_PLANE_URL,
        ZEROS_REQUIRE_ACCOUNT: "1", ZEROS_ACCOUNT_JWT_CONTRACT: "zeros-access-v1",
        ZEROS_ACCOUNT_JWT_ISS: preview.AUTH_ISSUER, ZEROS_ACCOUNT_JWT_AUD: preview.AUTH_AUDIENCE,
        ZEROS_ACCOUNT_JWT_CLIENT_ID: preview.AUTH_DESKTOP_CLIENT_ID, ZEROS_ACCOUNT_JWT_JWKS_URL: preview.AUTH_JWKS_URL,
        ZEROS_ACCOUNT_JWT_SECRET: "", ZEROS_ACCOUNT_JWT_PUBLIC_KEY: "", ZEROS_ACCOUNT_JWT_ISSUER: "", ZEROS_ACCOUNT_JWT_SKEW: "",
      });
    expect(() => installedDevEngineEnvironment({ ...env, VITE_CONTROL_PLANE_URL: "https://api.zeros.build" })).toThrow();
    expect(() => installedDevEngineEnvironment({ ...env, AUTH_AUDIENCE: "other" })).toThrow();
    await expect(packagingPlan(args, source, async () => config({ ...preview, VITE_CONTROL_PLANE_URL: PREVIEW_API_ORIGIN })))
      .rejects.toThrow(/control_plane_origin/);
    await expect(packagingPlan(args, { ...source, ...relay, ZEROS_INTERNAL_DIRECT_HOSTS: "1" }, fetchConfig)).rejects.toThrow(/Choose one/);
  });

  it("keeps a standalone offline owner offline despite build shell settings", async () => {
    const { env } = await packagingPlan(["--dev-dir"], source);
    const settings = installedDevEngineEnvironment({ ...env,
      ZEROS_CONTROL_PLANE_URL: "https://other.example", ZEROS_ACCOUNT_JWT_ISS: "https://other.example" });
    expect(settings).toMatchObject({
      ZEROS_REQUIRE_ACCOUNT: "1", ZEROS_CONTROL_PLANE_URL: "https://control.invalid",
      ZEROS_ACCOUNT_JWT_ISS: "", ZEROS_ACCOUNT_JWT_JWKS_URL: "", ZEROS_ACCOUNT_JWT_SECRET: "",
    });
    expect(Object.values(settings)).not.toContain("https://other.example");
  });

  it.each([[], ["--mac"], ["--dev-dir", "--publish", "always"], ["--dev-dir", "--env", "../other"], ["--dev-dir", "-c.appId=com.zeros"]])(
    "rejects invalid packaging input %j", async (...args) => {
      await expect(packagingPlan(args, source)).rejects.toThrow();
    },
  );

  it.each(["stable", "alpha"])("keeps the %s release entry separate", async channel => {
    const release = { ZEROS_CHANNEL: channel };
    await expect(packagingPlan(["--dev-dir"], release)).rejects.toThrow(/ZEROS_CHANNEL=dev/);
    const { commands } = await packagingPlan(["--publish", "never"], release);
    expect(commands).toHaveLength(1);
    expect(commands[0].slice(0, 4)).toEqual(["exec", "electron-builder", "--config", "electron-builder.yml"]);
    expect(commands[0].slice(-2)).toEqual(["--publish", "never"]);
    expect(commands[0].includes("-c.appId=com.zeros.alpha")).toBe(channel === "alpha");
  });
});
