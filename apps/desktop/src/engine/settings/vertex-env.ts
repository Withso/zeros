import { homedir } from "node:os";
import path from "node:path";
import { claudeRouteFlag } from "@zeros/protocol/claude-route";
import { VERTEX_DEFAULT_REGION, VERTEX_PROJECT_PATTERN, VERTEX_REGION_PATTERN } from "@zeros/protocol/claude-vertex";
import { clearAnthropicCredentials, fileSignal, type ClaudeUserSettings } from "./bedrock-env";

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

/** Where Google's client libraries look for this computer's sign-in: a named
 * file first, then the one `gcloud auth application-default login` writes. */
function credentialFiles(settings?: ClaudeUserSettings): string[] {
  const named = settings?.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (typeof named === "string" && named) return [named];
  return [process.env.CLOUDSDK_CONFIG, path.join(homedir(), ".config", "gcloud")]
    .flatMap(folder => folder ? [path.join(folder, "application_default_credentials.json")] : []);
}

/** Metadata only. Detect replacements, deletions and refreshes in place. */
export function vertexCredentialFileSignal(settings?: ClaudeUserSettings): string {
  return JSON.stringify(credentialFiles(settings).map(fileSignal));
}

/** True only when nothing on this Mac can sign in to Google. Claude's own status
 * reports Vertex as signed in either way. Elsewhere a metadata server may
 * supply the sign-in, so the first request decides. */
export function vertexSignInMissing(settings?: ClaudeUserSettings, platform = process.platform): boolean {
  if (platform !== "darwin" || settings?.gcpAuthRefresh) return false;
  const value = (key: string) => settings?.env[key] ?? process.env[key];
  if (claudeRouteFlag(value("CLAUDE_CODE_SKIP_VERTEX_AUTH")) || value("GCE_METADATA_HOST") || value("GCE_METADATA_IP")) return false;
  return credentialFiles(settings).every(file => fileSignal(file) === null);
}

export function applyVertexEnv(
  env: Record<string, string>,
  enabled: boolean,
  project?: string,
  region?: string,
): void {
  if (!enabled) {
    if (claudeRouteFlag(env.CLAUDE_CODE_USE_VERTEX) || claudeRouteFlag(process.env.CLAUDE_CODE_USE_VERTEX))
      env.CLAUDE_CODE_USE_VERTEX = "0";
    return;
  }
  // Only the ambient environment supplies Google variables here, as for AWS.
  for (const key of Object.keys(env)) {
    if (!isVertexEnvKey(key)) continue;
    const trusted = process.env[key];
    if (trusted === undefined) delete env[key];
    else env[key] = trusted;
  }
  env.CLAUDE_CODE_USE_VERTEX = "1";
  if (project) env.ANTHROPIC_VERTEX_PROJECT_ID = project;
  env.CLOUD_ML_REGION = resolveVertexRegion(region);
  clearAnthropicCredentials(env);
}

/** Names that choose the Google project, region, endpoint or sign-in. An app's
 * own Google settings, such as an OAuth client, are not among them. */
export function isVertexEnvKey(key: string): boolean {
  return /^(?:ANTHROPIC_VERTEX_|VERTEX_REGION_|CLOUDSDK_|GCE_METADATA_|GOOGLE_CLOUD_|GOOGLE_EXTERNAL_ACCOUNT_)/.test(key) ||
    ["CLOUD_ML_REGION", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "GCLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS"].includes(key);
}

export function resolveVertexRegion(region?: string): string {
  return [region, process.env.CLOUD_ML_REGION]
    .find(value => value && VERTEX_REGION_PATTERN.test(value)) || VERTEX_DEFAULT_REGION;
}
