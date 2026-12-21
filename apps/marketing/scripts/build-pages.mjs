#!/usr/bin/env node
/**
 * Build apps/marketing/dist as the complete zeros-marketing Cloudflare Pages
 * artifact: the Vite site plus `_headers`, `_routes.json`, robots, legal files
 * and the deployment manifest. functions/ beside dist/ holds the middleware;
 * `wrangler pages deploy dist` run from apps/marketing bundles it.
 *
 *   node scripts/build-pages.mjs                       # reuse local deps
 *   node scripts/build-pages.mjs --standalone-install  # CI and deploys
 *   node scripts/build-pages.mjs --skip-build          # finalize existing dist
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createDeploymentManifest,
  DEPLOYMENT_MANIFEST_PATH,
  pagesHeaders,
  pagesRoutes,
  ROBOTS_TXT,
} from "../edge/pages.mjs";

const MARKETING = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(MARKETING, "../..");
const DIST = path.join(MARKETING, "dist");
const LEGAL_FILES = [
  ["LICENSE", "LICENSE.txt"],
  ["THIRD-PARTY-NOTICES.md", "THIRD-PARTY-NOTICES.md"],
  ["THIRD-PARTY-LICENSES.txt", "THIRD-PARTY-LICENSES.txt"],
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

function run(cmd, args, cwd) {
  console.log(`$ ${cmd} ${args.join(" ")}  (cwd=${cwd})`);
  const result = spawnSync(cmd, args, { cwd, stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** Install from apps/marketing/pnpm-lock.yaml with `--ignore-workspace`:
 *  `pnpm install --filter` cannot narrow a workspace install (pnpm/pnpm#8318),
 *  and the root graph would download Electron and compile native modules on
 *  the deploy machine. After changing package.json, refresh the lockfile:
 *    pnpm --dir apps/marketing install --ignore-workspace --lockfile-only
 *  Standalone mode always reinstalls so a root install cannot mask lock drift. */
function ensureDeps(standaloneInstall) {
  if (!existsSync(path.join(MARKETING, "pnpm-lock.yaml"))) {
    fail("apps/marketing/pnpm-lock.yaml not found — regenerate with:\n" +
      "  pnpm --dir apps/marketing install --ignore-workspace --lockfile-only");
  }
  if (!standaloneInstall && existsSync(path.join(MARKETING, "node_modules", ".bin", "vite"))) {
    console.log("Marketing deps already present — skipping pnpm install.");
    return;
  }
  run("corepack", ["enable"], REPO_ROOT);
  run("pnpm", ["install", "--ignore-workspace", "--frozen-lockfile"], MARKETING);
}

/** Install dependencies and run the Vite build into apps/marketing/dist. */
export function buildMarketing({ standaloneInstall = false } = {}) {
  ensureDeps(standaloneInstall);
  run("pnpm", ["run", "build"], MARKETING);
}

function sourceCommit() {
  const injected = [process.env.ZEROS_COMMIT_SHA, process.env.CF_PAGES_COMMIT_SHA, process.env.GITHUB_SHA]
    .map((value) => (value || "").trim())
    .find(Boolean);
  return injected || execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

/** Add the Pages edge files to an existing Vite build. */
export function finalizePages() {
  if (!existsSync(path.join(DIST, "index.html")) || !existsSync(path.join(DIST, "spa.html"))) {
    fail(`Missing ${DIST}/index.html or spa.html — did the marketing build run?`);
  }
  // A top-level 404.html also stops Pages from serving index.html with 200
  // for every unmatched path.
  if (!existsSync(path.join(DIST, "404.html"))) fail(`Missing ${DIST}/404.html`);
  writeFileSync(path.join(DIST, "_headers"), pagesHeaders());
  writeFileSync(path.join(DIST, "_routes.json"), `${JSON.stringify(pagesRoutes(), null, 2)}\n`);
  writeFileSync(path.join(DIST, "robots.txt"), ROBOTS_TXT);
  writeFileSync(
    path.join(DIST, DEPLOYMENT_MANIFEST_PATH.slice(1)),
    `${JSON.stringify(createDeploymentManifest(sourceCommit()))}\n`,
  );
  for (const [source, name] of LEGAL_FILES) {
    const file = path.join(REPO_ROOT, source);
    if (!existsSync(file)) fail(`Missing required legal distribution file: ${file}`);
    copyFileSync(file, path.join(DIST, name));
  }
  console.log(`Pages artifact ready → ${DIST}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (!process.argv.includes("--skip-build")) {
    buildMarketing({ standaloneInstall: process.argv.includes("--standalone-install") });
  }
  finalizePages();
}
