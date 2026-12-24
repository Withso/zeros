import { chmod, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isAntigravityStartupEnvName } from "@zeros/protocol";
import type { AcpCredentialSnapshot } from "@zeros/protocol/provider-auth";
import { zerosDataDir } from "../../../db/paths";
import { stripEngineAuthorityEnv } from "../shared/config-isolation";
import { ANTIGRAVITY_HOST_DIR_ENV, antigravityHostKeyStore } from "./host";

const GOOGLE_AUTH_AND_ROUTING = new Set([
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_VERTEX_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_DEFAULT_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_REGION",
  "GOOGLE_CLOUD_UNIVERSE_DOMAIN",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GENAI_USE_ENTERPRISE",
  "GOOGLE_GENAI_API_VERSION",
  "CLOUD_CODE_URL",
  "CLOUDSDK_CONFIG",
  "CLOUDSDK_ACTIVE_CONFIG_NAME",
  "CLOUDSDK_AUTH_IMPERSONATE_SERVICE_ACCOUNT",
  "CLOUDSDK_CORE_ACCOUNT",
  "CLOUDSDK_CORE_PROJECT",
  "GCE_METADATA_HOST",
  "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
  "GOOGLE_API_CERTIFICATE_CONFIG",
  "GOOGLE_API_USE_CLIENT_CERTIFICATE",
  "GOOGLE_API_USE_MTLS",
  "GOOGLE_API_USE_MTLS_ENDPOINT",
  "EXPERIMENTAL_GOOGLE_API_USE_S2A",
]);

export const GEMINI_KEY_SLOT = "gemini-api-key";

export function antigravityEnvironment(
  environment: Readonly<Record<string, string>>,
  credential: AcpCredentialSnapshot | null,
): Record<string, string> {
  const env = stripEngineAuthorityEnv(environment);
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (isAntigravityStartupEnvName(upper) || GOOGLE_AUTH_AND_ROUTING.has(upper)) {
      delete env[name];
    } else if (upper === "XDG_RUNTIME_DIR" || upper === "DBUS_SESSION_BUS_ADDRESS") {
      // A workspace can set these for its own processes. Only the device can
      // choose the location of the native keyring that receives this login.
      delete env[name];
      const deviceValue = process.env[upper];
      if (deviceValue) env[upper] = deviceValue;
    }
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (env[ANTIGRAVITY_HOST_DIR_ENV]) {
    // The computer's own sign-in alone: a key saved for this app isn't the host account's.
    delete env[ANTIGRAVITY_HOST_DIR_ENV];
    return { ...env, ...antigravityHostKeyStore() };
  }
  if (credential?.method === "api-key") {
    const key = credential.keys[GEMINI_KEY_SLOT];
    if (!key)
      throw new Error(
        "Save a Gemini API key in Settings → Agents → Antigravity.",
      );
    env.GEMINI_API_KEY = key;
  }
  return env;
}

export function antigravityCredentialReady(
  credential: AcpCredentialSnapshot | null,
): boolean | undefined {
  return credential?.method === "api-key"
    ? Boolean(credential.keys[GEMINI_KEY_SLOT])
    : undefined;
}

export function antigravityApiKeyDir(): string {
  return join(zerosDataDir(), "antigravity-api-key");
}

export function antigravityAuthenticateMethod(
  env: Readonly<Record<string, string>>,
): string | undefined {
  return env.GEMINI_API_KEY ? "gemini-api-key" : undefined;
}

export async function antigravityAcpArgs(
  apiKeyMode: boolean,
): Promise<string[]> {
  const args = ["acp", "--process-per-session"];
  if (!apiKeyMode) return args;
  // authenticate persists its method to this Gemini root. Keep the default agy
  // and Conductor profile intact across key changes, session resume and discovery.
  const root = antigravityApiKeyDir();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory())
    throw new Error("The Zeros Antigravity profile must be a directory.");
  if ((stat.mode & 0o777) !== 0o700) await chmod(root, 0o700);
  return [...args, "--gemini-dir", root];
}
