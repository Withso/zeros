import { Hono } from "hono";

import type { Config } from "./config.js";
import { PREVIEW_API_ORIGIN, PREVIEW_APP_ORIGIN } from "./development-environment.js";

const ALPHA_APP_ORIGIN = "https://app-alpha.zeros.build";
const ALPHA_API_ORIGIN = "https://api-alpha.zeros.build";
const CLIENT_ID = /^client_[A-Za-z0-9_-]{1,240}$/;

type PublicAuthContract = { environment: "alpha" | "preview"; appOrigin: string; audience: string; controlPlaneUrl: string };

/** Alpha, or a Zeros Dev preview reached only through its router base. Local
 * and hosted Dev stacks, and Production, publish nothing. */
function publicAuthContract(config: Config): PublicAuthContract | null {
  const development = config.development;
  if (development && "kind" in development && development.kind === "preview") {
    return { environment: "preview", appOrigin: PREVIEW_APP_ORIGIN, audience: PREVIEW_API_ORIGIN,
      controlPlaneUrl: `${PREVIEW_API_ORIGIN}/p/${development.slot}/${development.lease}` };
  }
  if (config.deploymentChannel !== "alpha") return null;
  return { environment: "alpha", appOrigin: ALPHA_APP_ORIGIN, audience: ALPHA_API_ORIGIN, controlPlaneUrl: ALPHA_API_ORIGIN };
}

/** Anonymous public-client discovery for Dev desktops. This response is an
 * explicit projection: no server configuration or credential is spread into it. */
export function createDevAuthConfigurationRoutes(config: Config): Hono {
  const app = new Hono();
  const contract = publicAuthContract(config);
  if (!contract) return app;

  app.get("/auth/desktop/dev-config", (c) => {
    c.header("cache-control", "no-store");
    const auth = config.auth;
    if (
      (contract.environment === "preview" ? config.previewWorkOS : config.workos)?.appOrigin !== contract.appOrigin ||
      auth.audience !== contract.audience ||
      !CLIENT_ID.test(auth.desktopClientId) ||
      !CLIENT_ID.test(auth.webClientId) ||
      auth.desktopClientId === auth.webClientId ||
      auth.issuer !==
        `https://api.workos.com/user_management/${auth.webClientId}` ||
      auth.jwksUrl !== `https://api.workos.com/sso/jwks/${auth.webClientId}`
    ) {
      return c.json({ error: "dev_auth_unavailable" }, 503);
    }
    return c.json({
      version: 1,
      environment: contract.environment,
      env: {
        AUTH_PROVIDER: "workos",
        AUTH_DESKTOP_CLIENT_ID: auth.desktopClientId,
        ...(auth.iosClientId ? { AUTH_IOS_CLIENT_ID: auth.iosClientId } : {}),
        ...(auth.androidClientId ? { AUTH_ANDROID_CLIENT_ID: auth.androidClientId } : {}),
        AUTH_ISSUER: auth.issuer,
        AUTH_JWKS_URL: auth.jwksUrl,
        AUTH_AUDIENCE: auth.audience,
        VITE_APP_BASE_URL: contract.appOrigin,
        VITE_CONTROL_PLANE_URL: contract.controlPlaneUrl,
      },
    });
  });
  return app;
}
