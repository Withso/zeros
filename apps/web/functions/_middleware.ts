// Host-aware gate for the zeros-web and zeros-ops Pages projects. Runs before
// every Functions route.

import { applyHostHeaders, classifyHost, robotsTxt, type HostKind } from "../lib/hosts";
import type { Env } from "../lib/session";
import { DEPLOYMENT_MANIFEST_PATH } from "../lib/deployment-manifest.mjs";
import { previewHealthResponse } from "../lib/preview-environment.mjs";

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

export const onRequest: PagesFunction<Env> = async (context) => {
  const { request, env, next } = context;
  const health = previewHealthResponse(request, env);
  if (health) return health;
  const url = new URL(request.url);
  const kind = classifyHost(url.hostname, env);

  // zeros.build deploys from zeros-marketing. If a marketing domain is ever
  // attached here, never run hub/auth handlers or mint cookies on it.
  if (kind === "marketing") {
    return withHeaders(
      new Response("Not found", { status: 404 }),
      kind,
      url.pathname,
    );
  }

  if (url.pathname === "/robots.txt" && request.method === "GET") {
    return withHeaders(robotsTxt(), kind, url.pathname);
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
