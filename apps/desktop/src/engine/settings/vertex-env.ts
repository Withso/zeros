import { homedir } from "node:os";
import path from "node:path";
import { claudeRouteFlag } from "@zeros/protocol/claude-route";
import { VERTEX_DEFAULT_REGION, VERTEX_PROJECT_PATTERN, VERTEX_REGION_PATTERN, VERTEX_UNSET_REGION } from "@zeros/protocol/claude-vertex";
import { loginShellEnv } from "../env/login-shell-env";
import { clearAnthropicCredentials, fileSignal, type ClaudeUserSettings } from "./bedrock-env";
import { isCredentialRedirectEnvName, isSecretEnvName } from "./env-names";

/** Project only the non-secret route inputs from Claude's own user settings. */
export function claudeUserVertexSettings(settings?: ClaudeUserSettings) {
  if (!settings) return;
  const { env } = settings;
  const flag = env.CLAUDE_CODE_USE_VERTEX;
  const matching = (value: unknown, pattern: RegExp) => typeof value === "string" && pattern.test(value) ? value : undefined;
  return {
    enabled: flag == null ? undefined : claudeRouteFlag(flag),
    project: matching(env.ANTHROPIC_VERTEX_PROJECT_ID, VERTEX_PROJECT_PATTERN),
    region: matching(env.CLOUD_ML_REGION, VERTEX_REGION_PATTERN),
  };
}

/** The computer's own value: its environment, then the person's login shell, where a key file is often named. */
function trusted(key: string): string | undefined {
  return process.env[key] ?? loginShellEnv()[key];
}

/** Where Claude looks for this computer's Google sign-in: a named key file, or
 * else the file that `gcloud auth application-default login` writes. */
function credentialFile(settings?: ClaudeUserSettings): string {
  const named = settings?.env.GOOGLE_APPLICATION_CREDENTIALS || trusted("GOOGLE_APPLICATION_CREDENTIALS");
  return typeof named === "string" && named ? named : path.join(homedir(), ".config", "gcloud", "application_default_credentials.json");
}

/** Metadata only. Detect replacements, deletions and refreshes in place. */
export function vertexCredentialFileSignal(settings?: ClaudeUserSettings): string {
  return JSON.stringify(fileSignal(credentialFile(settings)));
}

/** True only when nothing on this Mac can sign in to Google. Claude's own status
 * reports Vertex as signed in either way. Elsewhere a metadata server may
 * supply the sign-in, so the first request decides. */
export function vertexSignInMissing(settings?: ClaudeUserSettings, platform = process.platform): boolean {
  if (platform !== "darwin" || settings?.gcpAuthRefresh) return false;
  const value = (key: string) => settings?.env[key] ?? trusted(key);
  if (claudeRouteFlag(value("CLAUDE_CODE_SKIP_VERTEX_AUTH")) || value("GCE_METADATA_HOST") || value("GCE_METADATA_IP")) return false;
  return fileSignal(credentialFile(settings)) === null;
}

/** `enabled` is undefined while nothing decided for or against the route: one that
 * the person saved as plain variables, say in Zeros' Environment settings, then
 * keeps running as it is. `picked`: the person chose Google Cloud in Zeros. */
export function applyVertexEnv(
  env: Record<string, string>,
  enabled: boolean | undefined,
  { picked = false, project, region }: { picked?: boolean; project?: string; region?: string } = {},
): void {
  if (enabled === undefined) return;
  if (!enabled) {
    if (claudeRouteFlag(env.CLAUDE_CODE_USE_VERTEX) || claudeRouteFlag(process.env.CLAUDE_CODE_USE_VERTEX))
      env.CLAUDE_CODE_USE_VERTEX = "0";
    return;
  }
  // Only this computer supplies Google variables here, never the checkout. Claude
  // still reads its own settings, which can select Vertex even in a checkout.
  for (const key of Object.keys({ ...process.env, ...env })) {
    if (!isVertexEnvKey(key)) continue;
    // Claude's process also inherits this computer's environment, so switch these off by value.
    if (picked && OTHER_ROUTES.includes(key)) env[key] = "0";
    else if (picked && region && key.startsWith("VERTEX_REGION_")) env[key] = "";
    // The person may have saved these in Zeros. Every other name comes only from this computer.
    else if (key in env && !isCredentialRedirectEnvName(key) && !isSecretEnvName(key)) {
      const value = trusted(key);
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  env.CLAUDE_CODE_USE_VERTEX = "1";
  if (project) env.ANTHROPIC_VERTEX_PROJECT_ID = project;
  const selected = [region, trusted("CLOUD_ML_REGION")].find(value => value && VERTEX_REGION_PATTERN.test(value)) ??
    (picked ? VERTEX_DEFAULT_REGION : undefined);
  if (selected) env.CLOUD_ML_REGION = selected;
  clearAnthropicCredentials(env);
}

/** Claude prefers some of these to Vertex. */
const OTHER_ROUTES = ["CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_MANTLE"];
const VERTEX_ENV_NAMES = new Set([
  ...OTHER_ROUTES, "CLOUD_ML_REGION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_CLOUD_UNIVERSE_DOMAIN",
]);

/** Names that choose Claude's Google project, region or endpoint. An app's own
 * Google settings, such as a storage bucket or a key file, are not among them. */
export function isVertexEnvKey(key: string): boolean {
  return VERTEX_ENV_NAMES.has(key) ||
    /^(?:ANTHROPIC_VERTEX_|ANTHROPIC_GOOGLE_CLOUD_|VERTEX_REGION_|GCE_METADATA_|GOOGLE_EXTERNAL_ACCOUNT_)/.test(key);
}

/** The region Claude uses under this environment. */
export function vertexRegion(env: Record<string, string> | undefined): string {
  const region = env?.CLOUD_ML_REGION;
  return region && VERTEX_REGION_PATTERN.test(region) ? region : VERTEX_UNSET_REGION;
}
