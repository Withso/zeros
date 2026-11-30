// Public sign-in values for a Dev desktop against one Zeros Dev preview lease
// (`pnpm electron:dev --env <slot>/<lease>`). Mirrors the preview branch of
// apps/desktop/electron/dev-workos-auth-policy.ts; nothing here reads or
// writes the shared Alpha profile.
import { fetchPublicAuthValues, publicAuthValues } from "./dev-auth-profile.mjs";

export const PREVIEW_API_ORIGIN = "https://dev-api.zeros.build";
export const PREVIEW_APP_ORIGIN = "https://dev-app.zeros.build";
// Public WorkOS Dev environment clients, pinned in source like the Electron
// policy so a fetched or inherited value can never select another application.
export const PREVIEW_WEB_CLIENT_ID = "client_01M8NWEJ557JGCGSVPW0PBSCK5";
export const PREVIEW_DESKTOP_CLIENT_ID = "client_01M8NWR2XZFAHM8P6GFB08D96C";
export const MAX_PREVIEW_INSTANCES = 4;
const TARGET = /^(zd-(?:[1-9][0-9]?|[a-z0-9]{8}))\/([0-9a-f]{12})$/;
const LABEL = "Zeros Dev preview";

/** `<slot>/<lease>` as the router addresses it: `/p/<slot>/<lease>`. */
export function parsePreviewTarget(raw) {
  const match = TARGET.exec(typeof raw === "string" ? raw : "");
  if (!match) throw new Error("--env needs a Zeros Dev preview as <slot>/<lease>, for example zd-2/0123456789ab");
  const [value, slot, lease] = match;
  return { value, slot, lease, controlPlaneUrl: `${PREVIEW_API_ORIGIN}/p/${slot}/${lease}` };
}

/** The exact public contract for this one preview, or the first mismatch. */
export function previewAuthEnvironmentIssue(env, target) {
  if (env.AUTH_PROVIDER !== "workos") return "provider";
  if (env.AUTH_DESKTOP_CLIENT_ID !== PREVIEW_DESKTOP_CLIENT_ID) return "desktop_client_id";
  if (env.VITE_APP_BASE_URL !== PREVIEW_APP_ORIGIN) return "app_origin";
  if (env.VITE_CONTROL_PLANE_URL !== target.controlPlaneUrl) return "control_plane_origin";
  if (env.AUTH_AUDIENCE !== PREVIEW_API_ORIGIN) return "audience";
  if (
    env.AUTH_ISSUER !== `https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}` ||
    env.AUTH_JWKS_URL !== `https://api.workos.com/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`
  ) {
    return "token_contract";
  }
  return null;
}

function assertPreviewEnvironment(env, target) {
  const issue = previewAuthEnvironmentIssue(env, target);
  if (issue) throw new Error(`Invalid ${LABEL} public sign-in configuration (${issue}).`);
  return env;
}

/** Ask the preview itself, through its router base, for its public values. */
export async function fetchPreviewAuthEnvironment(target, fetchImpl = fetch) {
  const env = await fetchPublicAuthValues({
    url: `${target.controlPlaneUrl}/auth/desktop/dev-config`,
    environment: "preview",
    label: LABEL,
    fetchImpl,
  });
  return assertPreviewEnvironment(env, target);
}

/** dev-instance.mjs re-checks what the launcher passed it: the public values
 * and a separate, isolated app identity, never the primary Alpha profile. */
export function previewInstanceAuthEnvironment(rawTarget, processEnv) {
  const target = parsePreviewTarget(rawTarget);
  if (!(processEnv.ZEROS_INSTANCE ?? "").trim() || processEnv.ZEROS_ISOLATE !== "1") {
    throw new Error("A Zeros Dev preview desktop needs its own isolated instance; start it with pnpm electron:dev --env");
  }
  return { env: assertPreviewEnvironment(publicAuthValues(processEnv), target), source: "preview", issue: null, target };
}

/** One app profile, engine data, secret store and port block per copy. */
export function previewInstanceSlugs(target, count) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PREVIEW_INSTANCES) throw new Error("Invalid preview instance count");
  return Array.from({ length: count }, (_, index) => `preview-${target.lease}-${String.fromCharCode(97 + index)}`);
}
