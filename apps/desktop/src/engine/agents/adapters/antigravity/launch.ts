import { chmod, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { zerosDataDir } from "../../../db/paths";
import type { AcpCredentialSnapshot } from "@zeros/protocol/provider-auth";
import { stripEngineAuthorityEnv } from "../shared/config-isolation";

export const GEMINI_KEY_SLOT = "gemini-api-key";

export function antigravityEnvironment(
  environment: Readonly<Record<string, string>>,
  credential: AcpCredentialSnapshot | null,
): Record<string, string> {
  const env = stripEngineAuthorityEnv(environment);
  delete env.GEMINI_API_KEY;
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (credential?.method === "api-key") {
    const key = credential.keys[GEMINI_KEY_SLOT];
    if (!key)
      throw new Error(
        "Save a Gemini API key in Settings → Agents → Antigravity.",
      );
    // The Gemini SDK prefers GOOGLE_API_KEY when both aliases are set.
    delete env.GOOGLE_API_KEY;
    // A repository-selected endpoint must not receive the device's saved key.
    delete env.GOOGLE_GEMINI_BASE_URL;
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
