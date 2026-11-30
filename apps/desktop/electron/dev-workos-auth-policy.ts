import type { DesktopAuthConfig } from "./workos-desktop-config";

const ALPHA_APP_ORIGIN = "https://app-alpha.zeros.build";
const ALPHA_API_ORIGIN = "https://api-alpha.zeros.build";
const PREVIEW_APP_ORIGIN = "https://dev-app.zeros.build";
const PREVIEW_AUDIENCE = "https://dev-api.zeros.build";
/** The router base of one Zeros Dev preview lease: `/p/<slot>/<lease>`. */
const PREVIEW_CONTROL_PLANE =
  /^https:\/\/dev-api\.zeros\.build\/p\/zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/;
// Public WorkOS Dev environment clients. Pinned in source, never read from the
// environment, so preview origins cannot be paired with any other application.
const PREVIEW_WEB_CLIENT_ID = "client_01M8NWEJ557JGCGSVPW0PBSCK5";
const PREVIEW_DESKTOP_CLIENT_ID = "client_01M8NWR2XZFAHM8P6GFB08D96C";
const WORKOS_API_ORIGIN = "https://api.workos.com";
const WORKOS_CLIENT_ID = /^client_[A-Za-z0-9_-]{1,240}$/;

export type DevWorkOSConfigurationIssue =
  | "provider"
  | "app_origin"
  | "control_plane_origin"
  | "audience"
  | "token_contract";

interface DevWorkOSConfiguration {
  auth: DesktopAuthConfig;
  appOrigin: string;
  controlPlaneOrigin: string;
}

function exactWorkOSClientPath(url: string, prefix: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.origin !== WORKOS_API_ORIGIN ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.pathname.startsWith(prefix)
  ) {
    return null;
  }
  const clientId = parsed.pathname.slice(prefix.length);
  return WORKOS_CLIENT_ID.test(clientId) ? clientId : null;
}

function previewConfigurationIssue(
  auth: Extract<DesktopAuthConfig, { provider: "workos" }>,
  controlPlaneOrigin: string,
): DevWorkOSConfigurationIssue | null {
  if (!PREVIEW_CONTROL_PLANE.test(controlPlaneOrigin)) return "control_plane_origin";
  if (auth.audience !== PREVIEW_AUDIENCE) return "audience";
  if (
    auth.desktopClientId !== PREVIEW_DESKTOP_CLIENT_ID ||
    exactWorkOSClientPath(auth.issuer, "/user_management/") !== PREVIEW_WEB_CLIENT_ID ||
    exactWorkOSClientPath(auth.jwksUrl, "/sso/jwks/") !== PREVIEW_WEB_CLIENT_ID
  ) {
    return "token_contract";
  }
  return null;
}

/**
 * Dev desktops accept exactly two contracts: Alpha, or one Zeros Dev preview
 * lease signed in through the pinned WorkOS Dev clients. The WorkOS desktop
 * client id is public, but the issuer/JWKS pair still has to identify the same
 * Web Application and the token audience/control-plane/app origins must remain
 * atomic. This prevents an ambient shell variable from silently aiming a Dev
 * build at Production.
 */
export function devWorkOSConfigurationIssue({
  auth,
  appOrigin,
  controlPlaneOrigin,
}: DevWorkOSConfiguration): DevWorkOSConfigurationIssue | null {
  if (auth.provider !== "workos") return "provider";
  if (appOrigin === PREVIEW_APP_ORIGIN) {
    return previewConfigurationIssue(auth, controlPlaneOrigin);
  }
  if (appOrigin !== ALPHA_APP_ORIGIN) return "app_origin";
  if (controlPlaneOrigin !== ALPHA_API_ORIGIN) {
    return "control_plane_origin";
  }
  if (auth.audience !== ALPHA_API_ORIGIN) return "audience";

  const issuerClient = exactWorkOSClientPath(auth.issuer, "/user_management/");
  const jwksClient = exactWorkOSClientPath(auth.jwksUrl, "/sso/jwks/");
  if (
    !WORKOS_CLIENT_ID.test(auth.desktopClientId) ||
    !issuerClient ||
    issuerClient !== jwksClient ||
    auth.desktopClientId === issuerClient
  ) {
    return "token_contract";
  }
  return null;
}
