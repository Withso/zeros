// Edge policy for the standalone zeros-marketing Cloudflare Pages project.
// The build script and functions/_middleware.ts both read this module, so the
// static `_headers`/`_routes.json` files and the runtime middleware cannot drift.

export const DEFAULT_APP_ORIGIN = "https://app.zeros.build";
export const DEPLOYMENT_MANIFEST_PATH = "/zeros-deployment.json";

/** Allows the Google Fonts stylesheet used by index.html. */
export const MARKETING_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

export const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": MARKETING_CSP,
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains; preload",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
});

/** Client routes other than `/`; src/lib/marketing-route.ts resolves them. */
export const MARKETING_SPA_PATHS = Object.freeze(["/changelog", "/privacy", "/terms"]);

/** Immutable public files served without invoking Functions. */
export const STATIC_EXCLUSIONS = Object.freeze([
  "/assets/*",
  "/agents/*",
  "/schemas/*",
  "/ZEROS-logo-name.svg",
  "/zeros-logo.png",
  "/zeros-logo.svg",
  "/zeros-wordmark.svg",
  "/LICENSE.txt",
  "/THIRD-PARTY-LICENSES.txt",
  "/THIRD-PARTY-NOTICES.md",
  "/robots.txt",
  DEPLOYMENT_MANIFEST_PATH,
]);

/** Same case-insensitive, trailing-slash-tolerant match as the client router. */
export function normalizeMarketingPath(pathname) {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "").toLowerCase() : pathname;
}

/** App surfaces that must never mint cookies or render on the marketing origin. */
export function isAppOnlyPath(pathname) {
  return (
    pathname === "/invite" ||
    pathname.startsWith("/workspace/") ||
    // A cloud workspace's page: /<organization slug>/w/<n>.
    /^\/[A-Za-z0-9-]{1,100}\/w\/[1-9][0-9]{0,9}$/.test(pathname) ||
    pathname === "/github/connected" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/")
  );
}

export function appOrigin(raw) {
  const value = String(raw || "").trim().replace(/\/$/, "");
  return value || DEFAULT_APP_ORIGIN;
}

/** Add the marketing security headers a route has not already set. */
export function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Route one request that Cloudflare sent through Functions. */
export async function handleMarketingRequest(request, { assets, appOrigin: rawAppOrigin }) {
  const url = new URL(request.url);
  if (isAppOnlyPath(url.pathname)) {
    const target = new URL(url.pathname + url.search, appOrigin(rawAppOrigin));
    return withSecurityHeaders(Response.redirect(target.toString(), 302));
  }
  // Pages Functions do not reliably honor `_redirects` for ASSETS fetches, so
  // client routes fetch the empty SPA shell explicitly; `/` keeps the
  // prerendered homepage in index.html.
  if (MARKETING_SPA_PATHS.includes(normalizeMarketingPath(url.pathname))) {
    return withSecurityHeaders(await assets.fetch(new URL("/spa", url.origin).toString()));
  }
  return withSecurityHeaders(await assets.fetch(request));
}

export function pagesRoutes() {
  return { version: 1, include: ["/*"], exclude: [...STATIC_EXCLUSIONS] };
}

/** `_headers` covers responses that bypass Functions (STATIC_EXCLUSIONS). */
export function pagesHeaders() {
  const lines = ["/*"];
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) lines.push(`  ${name}: ${value}`);
  lines.push("", DEPLOYMENT_MANIFEST_PATH, "  Cache-Control: no-store", "");
  return lines.join("\n");
}

export const ROBOTS_TXT = "User-agent: *\nAllow: /\n";

/** Public, non-secret proof of the exact source revision this project serves. */
export function createDeploymentManifest(commitSha) {
  const normalized = String(commitSha || "").trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(normalized)) {
    throw new TypeError("deployment manifest requires a 40-character Git commit SHA");
  }
  return { version: 1, commitSha: normalized, surface: "marketing" };
}
