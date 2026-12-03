import { Hono, type Handler } from "hono";

import type { NativeAuthorizationOptions, WorkOSDesktopAuthorizationProvider } from "./workos-provider.js";

const DESKTOP_SCHEMES = new Set([
  "zeros",
  "zeros-alpha",
  "zeros-dev",
]);
const TOKEN_PART = /^[A-Za-z0-9_-]{43}$/;
type IosScheme = "zeros-ios-alpha" | "zeros-ios";

function validState(state: string, iosScheme?: IosScheme): boolean {
  if (state.length > 256) return false;
  const separator = state.indexOf(".");
  if (separator < 1 || state.indexOf(".", separator + 1) !== -1) return false;
  const scheme = state.slice(0, separator);
  return (
    (iosScheme ? scheme === iosScheme : DESKTOP_SCHEMES.has(scheme)) &&
    TOKEN_PART.test(state.slice(separator + 1))
  );
}

function invalidRequest(platform: string): Response {
  return new Response(`Invalid ${platform} sign-in request`, {
    status: 400,
    headers: { "cache-control": "no-store" },
  });
}

function start(
  appOrigin: string,
  authorizationUrl: (options: NativeAuthorizationOptions) => string,
  iosScheme?: IosScheme,
): Handler {
  const platform = iosScheme ? "ios" : "desktop";
  return (c) => {
    const url = new URL(c.req.url);
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    // Adding an account must not silently reuse the browser's AuthKit session.
    const fresh = url.searchParams.getAll("fresh");
    if (
      !validState(state, iosScheme) ||
      !TOKEN_PART.test(codeChallenge) ||
      (iosScheme && (url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code_challenge").length !== 1)) ||
      fresh.length > 1 ||
      (fresh.length === 1 && fresh[0] !== "1")
    ) {
      return invalidRequest(platform);
    }
    try {
      const target = new URL(authorizationUrl({
        state,
        codeChallenge,
        redirectUri: `${appOrigin}/auth/${platform}/callback`,
        ...(fresh.length ? { fresh: true } : {}),
      }));
      if (target.protocol !== "https:" || target.username || target.password) {
        return invalidRequest(platform);
      }
      return new Response(null, {
        status: 303,
        headers: {
          location: target.toString(),
          "cache-control": "no-store",
          pragma: "no-cache",
          "referrer-policy": "no-referrer",
        },
      });
    } catch {
      return new Response("The sign-in service is temporarily unavailable", {
        status: 503,
        headers: { "cache-control": "no-store" },
      });
    }
  };
}

export function createWorkOSNativeAuthorizationRoutes(
  provider: WorkOSDesktopAuthorizationProvider,
  appOrigin: string,
  ios?: { scheme: IosScheme; authorizationUrl: (options: NativeAuthorizationOptions) => string },
): Hono {
  const app = new Hono();
  app.get("/auth/desktop/start", start(appOrigin, options => provider.desktopAuthorizationUrl(options)));
  if (ios) app.get("/auth/ios/start", start(appOrigin, ios.authorizationUrl, ios.scheme));
  return app;
}
