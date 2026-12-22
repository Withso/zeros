#!/usr/bin/env node
// ZEROS_CHANNEL=dev node scripts/electron-builder-run.mjs --dev-dir [--env <slot>/<lease>]
// Only release channels forward extra arguments to electron-builder.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { previewControllerBuild, systemEnvironment } from "./dev-environment/state.mjs";
import { fetchPreviewAuthEnvironment, parsePreviewTarget } from "./dev-preview-profile.mjs";
import { acquireCheckoutLauncherLock } from "./exclusive-file-lock.mjs";

const OVERRIDES = {
  // Production: no overrides — use electron-builder.yml exactly as written.
  stable: [],
  // Alpha: the continuous channel built from every merge to main, with its own
  // identity, dock icon and feed prefix so an installed Alpha never updates
  // itself into Production.
  alpha: [
    "-c.appId=com.zeros.alpha",
    "-c.productName=Zeros Alpha",
    "-c.mac.icon=build/icons/icon-alpha.icns",
    // Must be explicit: electron-builder does NOT derive the channel from an
    // -alpha version (it defaults to "latest"), and without this the build writes
    // latest-mac.yml and the release workflow's alpha-mac.yml guard fails.
    "-c.publish.channel=alpha",
    // The rolling `alpha` release tag, not electron-builder.yml's
    // /releases/latest/download URL. Runtime setFeedURL in apps/desktop/electron/updater.ts
    // points at the same base; this keeps the baked app-update.yml truthful too.
    // `?static=1` pins electron-updater's per-poll noCache query off (see the
    // publish block comment in electron-builder.yml).
    "-c.publish.url=https://github.com/Withso/zeros/releases/download/alpha?static=1",
    "-c.dmg.artifactName=Zeros-Alpha-${version}-${arch}.${ext}",
    "-c.mac.artifactName=Zeros-Alpha-${version}-${arch}-mac.${ext}",
  ],
};

const root = fileURLToPath(new URL("..", import.meta.url));
const devApp = ".tmp/dev-desktop/mac-arm64/Zeros Dev.app";

export async function packagingPlan(args, source, fetchImpl = fetch) {
  const channel = source.ZEROS_CHANNEL || "stable";
  const builder = ["exec", "electron-builder", "--config"];
  if (channel !== "dev") {
    if (args.includes("--dev-dir")) throw new Error("--dev-dir requires ZEROS_CHANNEL=dev");
    if (!Object.hasOwn(OVERRIDES, channel)) throw new Error("Expected stable, alpha or dev channel.");
    return {
      env: { ...source, ZEROS_CHANNEL: channel },
      commands: [[...builder, "electron-builder.yml", ...OVERRIDES[channel], ...args]],
    };
  }

  if (args[0] !== "--dev-dir" || !(args.length === 1 || (args.length === 3 && args[1] === "--env"))) {
    throw new Error("Expected --dev-dir [--env <slot>/<lease>] for an internal Mac build.");
  }
  const controller = previewControllerBuild(source);
  const target = args.length === 3 ? parsePreviewTarget(args[2]) : null;
  const auth = target
    ? await fetchPreviewAuthEnvironment(target, fetchImpl)
    : { VITE_CONTROL_PLANE_URL: "https://control.invalid", VITE_APP_BASE_URL: "https://desktop.invalid" };
  return {
    env: {
      ...systemEnvironment(source), ...auth,
      ...(controller.ZEROS_CHANNEL ? controller : { ZEROS_INTERNAL_DIRECT_HOSTS: "1" }),
      ZEROS_CHANNEL: "dev", VITE_ZEROS_CHANNEL: "dev", ZEROS_CLOUD_WORKSPACES_ENABLED: String(!!target),
      VITE_POSTHOG_KEY_PROD: "", VITE_POSTHOG_KEY_DEV: "", CSC_IDENTITY_AUTO_DISCOVERY: "false",
    },
    // The checkout may contain a different channel's main, renderer or engine.
    commands: [
      ["build:ripgrep"], ["build:sidecar"], ["electron:compile"], ["build:ui"],
      [...builder, "scripts/electron-builder-dev.cjs", "--mac", "--arm64", "--dir", "--publish", "never"],
    ],
  };
}

async function run() {
  const dev = process.env.ZEROS_CHANNEL === "dev";
  if (dev && (process.platform !== "darwin" || process.arch !== "arm64")) {
    throw new Error("The installed Dev desktop requires an Apple silicon Mac.");
  }
  const { env, commands } = await packagingPlan(process.argv.slice(2), process.env);
  const release = dev ? acquireCheckoutLauncherLock(root, { launcher: "electron-builder-run --dev-dir" }) : null;
  try {
    console.log(`[electron-builder-run] channel=${env.ZEROS_CHANNEL}`);
    for (const args of commands) {
      const result = spawnSync("pnpm", args, { cwd: root, env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) return result.status ?? 1;
    }
    if (dev) {
      if (existsSync(new URL(`../${devApp}/Contents/Resources/app-update.yml`, import.meta.url)))
        throw new Error("The internal Dev build must not contain an update feed.");
      execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", devApp], { cwd: root, stdio: "inherit" });
    }
    return 0;
  } finally {
    release?.();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await run(); }
  catch (error) {
    console.error(`[electron-builder-run] ${error.message}`);
    process.exitCode = 1;
  }
}
