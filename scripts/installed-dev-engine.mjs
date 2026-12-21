import { resolveDesktopEngineAuthEnv } from "../apps/desktop/electron/desktop-engine-auth-config.ts";
import { parsePreviewTarget, previewAuthEnvironmentIssue, PREVIEW_API_ORIGIN } from "./dev-preview-profile.mjs";

export function installedDevEngineEnvironment(env) {
  const origin = env.VITE_CONTROL_PLANE_URL || "https://control.invalid";
  let auth = { provider: "none" };
  if (origin !== "https://control.invalid") {
    const target = parsePreviewTarget(origin.slice(`${PREVIEW_API_ORIGIN}/p/`.length));
    if (previewAuthEnvironmentIssue(env, target)) throw new Error("Inconsistent installed Dev engine configuration.");
    auth = {
      provider: "workos", desktopClientId: env.AUTH_DESKTOP_CLIENT_ID, audience: env.AUTH_AUDIENCE,
      issuer: env.AUTH_ISSUER, jwksUrl: env.AUTH_JWKS_URL,
    };
  }
  return {
    ZEROS_CONTROL_PLANE_URL: origin,
    ZEROS_ACCOUNT_JWT_SECRET: "", ZEROS_ACCOUNT_JWT_PUBLIC_KEY: "", ZEROS_ACCOUNT_JWT_ISSUER: "", ZEROS_ACCOUNT_JWT_SKEW: "",
    ...resolveDesktopEngineAuthEnv(auth, {}, false),
  };
}
