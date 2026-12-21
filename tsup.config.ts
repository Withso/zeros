import { defineConfig } from "tsup";
import * as fs from "fs";

const pkg = JSON.parse(fs.readFileSync("./package.json", "utf-8"));
const VERSION = pkg.version;

// Mac-only pivot: browser library and Vite plugin builds removed.
// This builds ONLY the engine, as the DEV sidecar bundle dist-engine/cli.js
// (run via `node dist-engine/cli.js` during `pnpm electron:dev`). The PACKAGED
// app does NOT ship this output — it bundles a separate bun-compiled single-file
// binary (scripts/build-sidecar.mjs → binaries/, wired in via electron-builder
// extraResources). See electron-builder.yml.
export default defineConfig([
  {
    entry: { cli: "apps/desktop/src/cli.ts" },
    format: ["cjs"],
    dts: false,
    splitting: false,
    sourcemap: true,
    clean: true,
    outDir: "dist-engine",
    onSuccess: async () => {
      // Standalone development launches resolve trusted helpers beside cli.js.
      // The packaged sidecar receives absolute resource paths from Electron.
      await Promise.all([
        fs.promises.copyFile("apps/desktop/src/engine/design/sass-host.cjs", "dist-engine/sass-host.cjs"),
        fs.promises.copyFile("apps/desktop/src/engine/agents/containment/host-process-supervisor.mjs", "dist-engine/host-process-supervisor.mjs"),
      ]);
    },
    platform: "node",
    target: "node18",
    external: [
      /^node:/,
      "postcss",
      "playwright-core",
      "chokidar",
      "ws",
      "tinyglobby",
      "@octokit/rest",
      // Native modules — bundling fails because tsup can't statically
      // resolve the .node binary. Stays external so the engine cli
      // imports the prebuilt native bindings at runtime.
      "better-sqlite3",
      // 01w (2026-05-20) — node-pty has a native binding (pty.node)
      // that can't be bundled. Loaded at runtime via Node's normal
      // resolver from node_modules/node-pty.
      "node-pty",
    ],
    // @decimalturn/toml-patch is ESM-only; bundle it (pure JS, dependency-free)
    // so the CJS engine bundle never `require()`s an ESM module — matches the
    // electron config. (Under bun the require would work, but node/electron paths
    // must not hit ERR_REQUIRE_ESM.)
    //
    // The @zeros workspace libraries export RAW .ts sources. An external
    // require only works on runtimes with TS type stripping. Force-bundle them
    // so the engine runs on every supported Node runtime.
    noExternal: [
      "@decimalturn/toml-patch",
      "parse5",
      /^entities(?:\/|$)/,
      // The shared S1 verifier (control-plane capability-verifier.ts and
      // capability-contract.ts) runs in the engine. Bundle jose (ESM-only)
      // and zod so each importer keeps the zod it is tested with (the
      // control plane's zod 3, the engine's zod 4) instead of the root zod.
      "jose",
      "zod",
      /^@zeros\/(?:design-core|design-web|design-runtime|protocol)/,
    ],
    define: {
      __VERSION__: JSON.stringify(VERSION),
      // Desktop cloud clients are release capabilities, not runtime prefs.
      // Bake an exact boolean so a packaged/dev engine bundle cannot be turned
      // on later by changing its inherited process environment.
      __ZEROS_CLOUD_WORKSPACES_ENABLED_BAKED__: JSON.stringify(
        process.env.ZEROS_CLOUD_WORKSPACES_ENABLED === "true",
      ),
      // The remote host's plaintext fixture key store is for source runs
      // only; no packaged engine may use it, whatever its environment.
      __ZEROS_HOST_FIXTURE_KEYS_BAKED__: "false",
    },
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
]);
