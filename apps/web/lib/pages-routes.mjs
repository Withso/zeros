/** Build the Pages Functions invocation policy for one isolated surface.
 *  Every path runs host middleware: Ops enforces its deny-by-default
 *  allowlist, and the app's stable-name UI assets take their runtime
 *  cache/CSP policy from lib/hosts.ts. */
export function pagesFunctionRoutes(surface) {
  if (surface !== "app" && surface !== "ops") {
    throw new TypeError("Pages surface must be app or ops");
  }
  return { version: 1, include: ["/*"], exclude: [] };
}
