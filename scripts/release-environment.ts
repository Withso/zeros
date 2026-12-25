import { CLOUD_WORKSPACES_DESKTOP_CAPABILITY_ENV } from "../apps/desktop/src/engine/cloud-workspace-capability";
import { SIGN_IN } from "./internal-release/place.mjs";

const EXPECTED = {
  alpha: {
    app: "https://app-alpha.zeros.build",
    api: "https://api-alpha.zeros.build",
  },
  production: {
    app: "https://app.zeros.build",
    api: "https://api.zeros.build",
  },
} as const;

export type HostedReleaseEnvironment = keyof typeof EXPECTED;

function httpsOrigin(raw: string | undefined): string | null {
  try {
    const url = new URL(raw ?? "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function exactHttpsUrl(raw: string | undefined): string | null {
  try {
    const url = new URL(raw ?? "");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return raw?.trim() || null;
  } catch {
    return null;
  }
}

export function releaseEnvironmentErrors(
  environment: HostedReleaseEnvironment,
  env: NodeJS.ProcessEnv,
): string[] {
  const expected = EXPECTED[environment];
  const errors: string[] = [];
  if (httpsOrigin(env.VITE_APP_BASE_URL) !== expected.app) {
    errors.push(`VITE_APP_BASE_URL must be ${expected.app}`);
  }
  if (httpsOrigin(env.VITE_CONTROL_PLANE_URL) !== expected.api) {
    errors.push(`VITE_CONTROL_PLANE_URL must be ${expected.api}`);
  }
  const cloudWorkspacesEnabled = env[CLOUD_WORKSPACES_DESKTOP_CAPABILITY_ENV];
  if (
    cloudWorkspacesEnabled !== undefined &&
    cloudWorkspacesEnabled !== "" &&
    cloudWorkspacesEnabled !== "true" &&
    cloudWorkspacesEnabled !== "false"
  ) {
    errors.push(
      "ZEROS_CLOUD_WORKSPACES_ENABLED must be true or false when set",
    );
  }
  const authProvider = env.AUTH_PROVIDER?.trim().toLowerCase() ?? "";
  if (authProvider !== "" && authProvider !== "workos") {
    errors.push("AUTH_PROVIDER must be workos or unset");
  }
  const desktopClientId = env.AUTH_DESKTOP_CLIENT_ID?.trim() ?? "";
  if (!desktopClientId) {
    errors.push("AUTH_DESKTOP_CLIENT_ID is required");
  } else if (!desktopClientId.startsWith("client_")) {
    errors.push("AUTH_DESKTOP_CLIENT_ID must be a WorkOS client ID");
  }
  // The app has these built in as the place it signs in at (internal-release/place.mjs), and won't build with another's.
  const signIn = SIGN_IN[environment];
  if (!exactHttpsUrl(env.AUTH_ISSUER)?.startsWith(`${signIn}/user_management/client_`)) {
    errors.push(`AUTH_ISSUER must be ${signIn}/user_management/<client ID>`);
  }
  if (!exactHttpsUrl(env.AUTH_JWKS_URL)?.startsWith(`${signIn}/sso/jwks/client_`)) {
    errors.push(`AUTH_JWKS_URL must be ${signIn}/sso/jwks/<client ID>`);
  }
  if (env.AUTH_AUDIENCE?.trim() !== expected.api) {
    errors.push(`AUTH_AUDIENCE must be ${expected.api}`);
  }
  for (const [name, value] of Object.entries(env)) {
    if (/^WORKOS(?:_[A-Z0-9]+)*_API_KEY$/i.test(name) && value?.trim()) {
      errors.push(`${name} must never be present in a desktop build`);
    }
  }
  const ref = env.GITHUB_REF?.trim();
  if (ref) {
    const validRef =
      environment === "alpha"
        ? ref === "refs/heads/main"
        : /^refs\/heads\/release\/\d+\.\d+\.\d+$/.test(ref);
    if (!validRef) {
      errors.push(
        `${environment} releases must run from ${
          environment === "alpha" ? "main" : "release/X.Y.Z"
        }`,
      );
    }
  }
  return errors;
}

const requested = process.argv[2] as HostedReleaseEnvironment | undefined;
if (process.argv[1]?.endsWith("release-environment.ts")) {
  if (!requested || !(requested in EXPECTED)) {
    console.error("Usage: release-environment.ts alpha|production");
    process.exit(1);
  }
  const errors = releaseEnvironmentErrors(requested, process.env);
  if (errors.length > 0) {
    console.error(`Unsafe ${requested} hosted environment routing:`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`Hosted environment routing verified: ${requested}`);
}
