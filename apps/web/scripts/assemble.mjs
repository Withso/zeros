#!/usr/bin/env node
/**
 * Assemble apps/web/dist for the zeros-web and zeros-ops Cloudflare Pages
 * projects. The marketing site deploys separately (apps/marketing,
 * .github/workflows/marketing-deploy.yml).
 *
 *   Framework preset:        None
 *   Build command:           npm run build
 *   Build output directory:  dist
 *   Root directory:          apps/web
 *
 * Local:
 *   cd apps/web && npm run dev
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pagesFunctionRoutes } from "../lib/pages-routes.mjs";
import {
  createDeploymentManifest,
  DEPLOYMENT_MANIFEST_PATH,
} from "../lib/deployment-manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_APP = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(WEB_APP, "../..");
const PUBLIC_SRC = path.join(WEB_APP, "public");
const ZEROS_TOKENS = path.join(REPO_ROOT, "styles", "zeros-tokens.css");
const OUT = path.join(WEB_APP, "dist");

function assemble() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });

  // 404.html is load-bearing: without it, Pages' implicit SPA mode serves the
  // first HTML file with 200 for every unmatched path.
  for (const name of [
    "_headers",
    "robots.txt",
    "404.html",
    "dashboard.css",
    "dashboard.js",
    "account-deletion.js",
    "ops.css",
    "ops.js",
  ]) {
    const src = path.join(PUBLIC_SRC, name);
    if (existsSync(src)) {
      writeFileSync(path.join(OUT, name), readFileSync(src));
    }
  }

  // Cloudflare auto-excludes static files from Functions. Keep stable hosted
  // UI assets inside host middleware so its runtime cache/CSP policy applies.
  const surface = process.env.ZEROS_SURFACE === "ops" ? "ops" : "app";
  writeFileSync(
    path.join(OUT, "_routes.json"),
    `${JSON.stringify(pagesFunctionRoutes(surface), null, 2)}\n`,
  );

  // Pages injects the source revision into every hosted build. Local builds
  // use the checked-out commit so the artifact remains inspectable without
  // inventing a placeholder that could accidentally pass deployment checks.
  const commitSha =
    (process.env.CF_PAGES_COMMIT_SHA || "").trim() ||
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
  const deploymentManifest = createDeploymentManifest(commitSha, surface);
  writeFileSync(
    path.join(OUT, DEPLOYMENT_MANIFEST_PATH.slice(1)),
    `${JSON.stringify(deploymentManifest)}\n`,
  );

  // The dashboard consumes the SAME primitive values as the desktop. Strip
  // Tailwind's build-only setup (`@theme`, package imports, source scanning)
  // and publish the concrete :root/theme blocks verbatim. This keeps the web
  // surface token-linked without forcing the Cloudflare package to install the
  // Electron renderer's entire Tailwind dependency graph.
  const tokenSource = readFileSync(ZEROS_TOKENS, "utf8");
  const concreteStart = tokenSource.indexOf("\n:root {");
  if (concreteStart < 0) {
    console.error(`Couldn't locate concrete :root tokens in ${ZEROS_TOKENS}`);
    process.exit(1);
  }
  writeFileSync(
    path.join(OUT, "dashboard-tokens.css"),
    `/* Generated from styles/zeros-tokens.css — do not edit here. */\n${tokenSource.slice(concreteStart + 1)}`,
  );

  console.log(`Assembled → ${OUT}`);
}

assemble();
