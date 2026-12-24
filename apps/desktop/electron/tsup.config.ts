// ──────────────────────────────────────────────────────────
// tsup config for the Electron main & preload processes.
// ──────────────────────────────────────────────────────────
//
// Output lands at `<repo>/dist-electron/`:
//   - main.cjs     (app entry, package.json "main" points here)
//   - preload.cjs  (injected via BrowserWindow webPreferences.preload)
//   - agent-control-preload.cjs  (the agent control bar over a Browser page)
//
// All are CommonJS because Electron's main process loader expects
// CJS by default. We switch to .cjs extension so Node doesn't try to
// interpret them as ESM due to package.json's implicit type.
// ──────────────────────────────────────────────────────────

import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";
import { cloudWorkspaceChannelEnabled } from "../shared/cloud-workspace-channel";

import { appPlace } from "../../../scripts/internal-release/place.mjs";
import { controllerBuild } from "./remote-hosts/controller-build";
const remote = controllerBuild(process.env.ZEROS_CHANNEL, process.env.ZEROS_INTERNAL_RELAY_PORT,
  process.env.ZEROS_INTERNAL_RELAY_ORIGIN, process.env.ZEROS_INTERNAL_DIRECT_HOSTS, appPlace(process.env.ZEROS_CHANNEL));

export default defineConfig({
  esbuildPlugins: remote.plugins,
  entry: {
    main: "apps/desktop/electron/main.ts",
    preload: "apps/desktop/electron/preload.ts",
    "agent-control-preload": "apps/desktop/electron/agent-control-preload.ts",
    // The Design recorder runs as its own Electron instance (design-recorder.ts).
    "design-recorder": "apps/desktop/electron/design-recorder-host.ts",
    // (preload-webview.ts deleted with the iframe migration —
    // workbench browser tabs are <iframe> elements, no separate
    // preload context to inject into.)
  },
  format: ["cjs"],
  outDir: "dist-electron",
  target: "node20",
  platform: "node",
  sourcemap: true,
  clean: true,
  outExtension: () => ({ js: ".cjs" }),
  // Bake the release channel at compile time so the Electron MAIN knows it
  // before any data-dir / updater code runs (the renderer uses VITE_ZEROS_CHANNEL
  // instead). "" in a normal dev compile → main falls back to the dev/packaged
  // signal; the alpha release workflow sets ZEROS_CHANNEL=alpha for this step.
  // main.ts reads this via `declare const __ZEROS_CHANNEL_BAKED__` and seeds
  // process.env.ZEROS_CHANNEL so the spawned engine inherits the same value.
  define: {
    ...remote.define,
    __ZEROS_INSTALLED_DEV_PROFILE__: JSON.stringify(
      process.env.ZEROS_CHANNEL === "dev" && process.env.ZEROS_LOCAL_DEVELOPMENT !== "1",
    ),
    __ZEROS_LOCAL_DEVELOPMENT_BUILD__: JSON.stringify(
      process.env.ZEROS_LOCAL_DEVELOPMENT === "1",
    ),
    __ZEROS_CHANNEL_BAKED__: JSON.stringify(process.env.ZEROS_CHANNEL || ""),
    // Independent desktop release capability. The exact boolean is compiled
    // into main.cjs; main then pins the engine child's inherited environment.
    // A packaged app cannot be enabled later with a launch-time env override.
    __ZEROS_CLOUD_WORKSPACES_ENABLED_BAKED__: JSON.stringify(
      cloudWorkspaceChannelEnabled(process.env.ZEROS_CHANNEL || "stable") &&
        process.env.ZEROS_CLOUD_WORKSPACES_ENABLED === "true",
    ),
    // Main-process GitHub App OAuth cannot read Vite's renderer-only
    // import.meta.env at runtime. Bake the same public control-plane origin into
    // main.cjs; an explicit ZEROS_CONTROL_PLANE_URL still overrides it in dev.
    __ZEROS_CONTROL_PLANE_URL_BAKED__: JSON.stringify(
      process.env.VITE_CONTROL_PLANE_URL || "",
    ),
    // Preview capabilities may be injected only into the deployment's exact
    // wildcard suffix. Bake the same public DNS boundary that fronts the
    // control-plane preview proxy; comma separation supports staged domains.
    __ZEROS_CLOUD_PREVIEW_HOST_SUFFIXES_BAKED__: JSON.stringify(
      process.env.VITE_CLOUD_WORKSPACE_PREVIEW_HOST_SUFFIXES ||
        process.env.CLOUD_WORKSPACE_PREVIEW_BASE_DOMAIN ||
        "",
    ),
    // SSH gateway host keys are public verification material, not credentials.
    // Bake the release-approved known_hosts document so packaged clients never
    // have to trust an unauthenticated key observed on their first connection.
    __ZEROS_CLOUD_SSH_KNOWN_HOSTS_B64_BAKED__: JSON.stringify(
      process.env.VITE_CLOUD_WORKSPACE_SSH_KNOWN_HOSTS_B64 || "",
    ),
    // Auth redemption/refresh happens in Electron main, not the renderer. Bake
    // the same channel-specific web origin there or Alpha silently falls
    // back to Production after the browser handoff.
    __ZEROS_APP_BASE_URL_BAKED__: JSON.stringify(
      process.env.VITE_APP_BASE_URL || "",
    ),
    // Desktop WorkOS is a public PKCE client. Bake only public verification
    // values; no WorkOS API key has a define or runtime input in Electron.
    __ZEROS_AUTH_PROVIDER_BAKED__: JSON.stringify(
      process.env.AUTH_PROVIDER || "",
    ),
    __ZEROS_AUTH_DESKTOP_CLIENT_ID_BAKED__: JSON.stringify(
      process.env.AUTH_DESKTOP_CLIENT_ID || "",
    ),
    __ZEROS_AUTH_ISSUER_BAKED__: JSON.stringify(process.env.AUTH_ISSUER || ""),
    __ZEROS_AUTH_JWKS_URL_BAKED__: JSON.stringify(
      process.env.AUTH_JWKS_URL || "",
    ),
    __ZEROS_AUTH_AUDIENCE_BAKED__: JSON.stringify(
      process.env.AUTH_AUDIENCE || "",
    ),
  },
  external: [
    "electron",
    // ESM-only package — Electron main is CJS, so this must stay external
    // and be loaded via a runtime dynamic `import()` (see loadOctokit in
    // apps/desktop/src/engine/git/github.ts). If tsup tries to inline it, the bundle
    // hits ERR_REQUIRE_ESM at app boot.
    "@octokit/rest",
    // The Cua Driver SDK is ESM with a native library that a packaged app
    // loads from app.asar.unpacked; main imports it on first computer use
    // (apps/desktop/electron/computer-use/driver.ts).
    "@trycua/cua-driver",
    // Native modules — never bundle, electron-rebuild handles the
    // platform-specific binary.
    "better-sqlite3",
    // node-pty: the Electron main no longer imports it, but sidecar.ts does a
    // runtime `require.resolve("node-pty")` to hand the engine the path for the
    // Node PTY host. Keep it external so esbuild leaves that resolve as a
    // runtime call against the app's node_modules instead of trying to inline
    // the native module.
    "node-pty",
    "sass",
  ],
  // @decimalturn/toml-patch is ESM-only ("type":"module"). tsup externalizes
  // package.json deps by default, which would leave a runtime `require()` of an
  // ESM module in the CJS main.cjs → ERR_REQUIRE_ESM at app boot. It's pure JS
  // and dependency-free, so force-bundle it (esbuild transpiles ESM→CJS inline)
  // rather than do the dynamic-import() dance the octokit packages use.
  //
  // @zeros workspace libraries export RAW .ts sources. Left external, a
  // runtime require in the CJS bundle makes Electron's embedded Node parse TypeScript →
  // `SyntaxError: Unexpected token 'export'` at app boot (a system Node ≥22.18
  // masks this via type stripping — Electron's does not). Force-bundle them.
  noExternal: [
    "@decimalturn/toml-patch",
    "parse5",
    /^entities(?:\/|$)/,
    // jose is ESM-only while Electron main is bundled as CommonJS. It is pure
    // JavaScript, so bundling keeps JWT verification boot-safe.
    "jose",
    /^@zeros\/(?:design-core|design-web|design-runtime|protocol)/,
  ],
  // Banner runs BEFORE any import resolution — lets us log and
  // catch uncaught exceptions even when one of the imported native
  // modules (node-pty) throws on load in packaged builds.
  // No effect in dev.
  banner: {
    js: readFileSync(new URL("./boot-trace.cjs", import.meta.url), "utf8"),
  },
});
