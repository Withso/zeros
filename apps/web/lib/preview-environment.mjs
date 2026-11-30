import { appOrigin } from "./hosts.ts";

/** Header the Zeros Dev preview control plane requires on every request except
 * its `/healthz` (apps/control-plane/src/development-environment.ts). */
export const PREVIEW_LEASE_HEADER = "X-Zeros-Preview-Lease";

const LEASE = /^[0-9a-f]{12}$/;

/** A Zeros Dev preview's web container is the only deployment given a lease.
 * Anything other than the exact shape leaves Alpha, Production and local
 * behavior untouched. */
export function previewLease(env) {
  const lease = env?.ZEROS_PREVIEW_LEASE;
  return typeof lease === "string" && LEASE.test(lease) ? lease : null;
}

/** Outside a preview the caller's headers are returned as the same value, so
 * an upstream request is identical to one built without this helper. */
export function withPreviewLease(env, headers) {
  const lease = previewLease(env);
  if (!lease) return headers;
  const merged = new Headers(headers);
  merged.set(PREVIEW_LEASE_HEADER, lease);
  return merged;
}

/** The router drops the browser's Host, so in a preview `request.url` names
 * the Railway service while the browser is on APP_ORIGIN. */
export function publicOrigin(request, env) {
  return previewLease(env) ? appOrigin(env) : new URL(request.url).origin;
}

/** Railway's healthcheck for the preview web service. */
export function previewHealthResponse(request, env) {
  if (!previewLease(env) || request.method !== "GET") return null;
  if (new URL(request.url).pathname !== "/healthz") return null;
  return Response.json(
    { ok: true },
    { headers: { "cache-control": "no-store" } },
  );
}
