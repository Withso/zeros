// Host-aware gate for the unified zeros-web Pages project.
//
// Runs before every Functions route. Marketing hosts (zeros.build, …) must
// never execute hub/auth handlers — those stay on app.zeros.build.
//
// CRITICAL: calling `next()` on a marketing request for `/` would still invoke
// functions/index.ts (Pages Functions win over static). So marketing traffic
// is served via env.ASSETS.fetch() and never reaches app Functions.

import {
  applyHostHeaders,
  classifyHost,
  isAppOnlyPath,
  appOrigin,
  normalizeMarketingPath,
  robotsTxt,
  type HostKind,
} from "../lib/hosts";
import type { Env } from "../lib/session";
import { DEPLOYMENT_MANIFEST_PATH } from "../lib/deployment-manifest.mjs";
import { INSTALLERS, packageLocation } from "../lib/packages";
import { previewHealthResponse } from "../lib/preview-environment.mjs";

/** Marketing client routes that must fall back to the SPA entrypoint.
 *  KEEP IN SYNC with apps/marketing/src/routes.tsx and the SPA_REDIRECTS
 *  list in scripts/assemble-marketing.mjs — middleware does this explicitly
 *  because env.ASSETS.fetch() does not always honor _redirects the same way as
 *  a bare static hit (observed as 308→/ for /changelog under wrangler pages
 *  dev). Anything NOT listed here gets the static 404.html. */
const MARKETING_SPA_PATHS = new Set(["/changelog", "/privacy", "/terms"]);
// The Ops console styles itself with the dashboard's stylesheet and tokens.
const OPS_STATIC_PATHS = new Set([
  "/ops.css",
  "/ops.js",
  "/dashboard.css",
  "/dashboard-tokens.css",
]);

function withHeaders(
  res: Response,
  kind: HostKind,
  pathname: string,
): Response {
  return applyHostHeaders(res, kind, pathname);
}

async function fetchMarketingAsset(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response> {
  const path = normalizeMarketingPath(url.pathname);
  // Known client routes → serve the empty SPA shell (spa.html; the resolver
  // takes over). index.html is the prerendered homepage and stays on `/`.
  if (MARKETING_SPA_PATHS.has(path)) {
    return env.ASSETS.fetch(new URL("/spa", url.origin).toString());
  }
  return env.ASSETS.fetch(request);
}

export const onRequest: PagesFunction<Env> = async (context) => {
  const { request, env, next } = context;
  const health = previewHealthResponse(request, env);
  if (health) return health;
  const url = new URL(request.url);
  const kind = classifyHost(url.hostname, env);

  // Host-specific robots.txt (static public/robots.txt is app-only Disallow;
  // marketing must stay crawlable for zeros.build SEO + schema discovery).
  if (url.pathname === "/robots.txt" && request.method === "GET") {
    return withHeaders(robotsTxt(kind), kind, url.pathname);
  }

  if (kind === "marketing") {
    const location = packageLocation(url.pathname);
    if (location) {
      return withHeaders(
        // Never kept, so that it can lead elsewhere from one moment to the next.
        new Response(null, {
          status: 302,
          headers: { location, "cache-control": "no-store" },
        }),
        kind,
        url.pathname,
      );
    }
    // App surfaces must not be reachable on the marketing host (would mint
    // host-only cookies on the wrong origin / confuse users).
    if (isAppOnlyPath(url.pathname)) {
      const target = new URL(url.pathname + url.search, appOrigin(env));
      return withHeaders(
        Response.redirect(target.toString(), 302),
        kind,
        url.pathname,
      );
    }
    // Serve the assembled marketing SPA (and SPA-fallback known client routes).
    // Do NOT call next() — that would run functions/index.ts on `/`.
    const res = await fetchMarketingAsset(env, request, url);
    // The two install lines. PowerShell takes them for a text only if they say so.
    if (res.ok && INSTALLERS.has(url.pathname)) {
      const text = new Response(res.body, res);
      text.headers.set("content-type", "text/plain; charset=utf-8");
      text.headers.set("cache-control", "no-cache");
      return withHeaders(text, kind, url.pathname);
    }
    return withHeaders(res, kind, url.pathname);
  }

  if (kind === "ops") {
    const allowed =
      url.pathname === "/" ||
      url.pathname === "/robots.txt" ||
      url.pathname.startsWith("/auth/") ||
      url.pathname.startsWith("/api/v1/ops/") ||
      url.pathname.startsWith("/api/v1/internal/account-recoveries/") ||
      url.pathname === DEPLOYMENT_MANIFEST_PATH ||
      OPS_STATIC_PATHS.has(url.pathname);
    if (!allowed) {
      return withHeaders(
        new Response("Not found", { status: 404 }),
        kind,
        url.pathname,
      );
    }
    return withHeaders(await next(), kind, url.pathname);
  }

  // App host: run the matching Functions route (or static fallback).
  const res = await next();
  return withHeaders(res, kind, url.pathname);
};
