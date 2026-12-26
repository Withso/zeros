import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN } from "@zeros/protocol/claude-bedrock";
import { claudeRouteFlag } from "@zeros/protocol/claude-route";

function readConfig(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024 * 1024) return;
    const bytes = Buffer.alloc(info.size);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.toString("utf8", 0, count);
  } catch {
    // These files are optional.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function awsConfigPath() {
  return process.env.AWS_CONFIG_FILE || path.join(homedir(), ".aws", "config");
}

function profileRegion(profile: string): string | undefined {
  const config = readConfig(awsConfigPath());
  if (!config) return;
  const section = profile === "default" ? "default" : `profile ${profile}`;
  let selected = false;
  for (const line of config.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) selected = header[1].trim().replace(/^profile "([^"]+)"$/, "profile $1") === section;
    else if (selected) {
      const region = /^\s*region\s*=\s*([^#;\s]+)/i.exec(line)?.[1];
      if (region && AWS_REGION_PATTERN.test(region)) return region;
    }
  }
}

export interface ClaudeUserSettings {
  env: Record<string, unknown>;
  gcpAuthRefresh?: unknown;
}

/** Claude's own user settings, which may override the launch environment. */
export function readClaudeUserSettings(configDir?: string): ClaudeUserSettings | undefined {
  const file = path.join(configDir || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "settings.json");
  const config = readConfig(file);
  if (!config) return;
  try {
    const settings = JSON.parse(config);
    if (!settings || typeof settings !== "object") return;
    return { gcpAuthRefresh: settings.gcpAuthRefresh, env: settings.env && typeof settings.env === "object" ? settings.env : {} };
  } catch {
    // The native probe can still report Claude's effective provider.
  }
}

/** Project only the non-secret route inputs used to map model IDs. */
export function claudeUserBedrockSettings(settings?: ClaudeUserSettings) {
  if (!settings) return;
  const { env } = settings;
  const flag = env.CLAUDE_CODE_USE_BEDROCK;
  const region = typeof env.AWS_REGION === "string" && AWS_REGION_PATTERN.test(env.AWS_REGION) ? env.AWS_REGION : undefined;
  const profile = typeof env.AWS_PROFILE === "string" && AWS_PROFILE_PATTERN.test(env.AWS_PROFILE) ? env.AWS_PROFILE : undefined;
  return { enabled: flag == null ? undefined : claudeRouteFlag(flag), region, profile };
}

/** Metadata only. Detect replacements, deletions and refreshes in place. */
export function fileSignal(file: string): number[] | null {
  try {
    const info = statSync(file, { throwIfNoEntry: false });
    return info ? [info.ino, info.size, info.mtimeMs, info.ctimeMs] : null;
  } catch {
    return null;
  }
}

export function bedrockCredentialFileSignal(): string {
  const aws = path.join(homedir(), ".aws");
  const ssoCache = path.join(aws, "sso", "cache");
  let ssoFiles: string[] = [];
  try { ssoFiles = readdirSync(ssoCache).filter(name => name.endsWith(".json")).sort(); } catch { /* optional */ }
  return JSON.stringify([
    fileSignal(awsConfigPath()),
    fileSignal(process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(aws, "credentials")),
    fileSignal(ssoCache),
    ssoFiles.map(name => [name, fileSignal(path.join(ssoCache, name))]),
  ]);
}

export function applyBedrockEnv(
  env: Record<string, string>,
  enabled: boolean,
  region?: string,
  profile?: string,
): void {
  if (!enabled) {
    if (claudeRouteFlag(env.CLAUDE_CODE_USE_BEDROCK) || claudeRouteFlag(process.env.CLAUDE_CODE_USE_BEDROCK))
      env.CLAUDE_CODE_USE_BEDROCK = "0";
    return;
  }
  // Only the ambient environment supplies AWS variables here. Claude still
  // reads its own settings, which can select Bedrock even in a checkout.
  for (const key of Object.keys(env)) {
    if (!isBedrockEnvKey(key)) continue;
    const trusted = process.env[key];
    if (trusted === undefined) delete env[key];
    else env[key] = trusted;
  }
  env.CLAUDE_CODE_USE_BEDROCK = "1";
  const selectedProfile = profile || process.env.AWS_PROFILE;
  if (selectedProfile) env.AWS_PROFILE = selectedProfile;
  env.AWS_REGION = resolveBedrockRegion(region, selectedProfile);
  clearAnthropicCredentials(env);
}

/** A company cloud must not receive, or fall back to, a personal Claude sign-in. */
export function clearAnthropicCredentials(env: Record<string, string>): void {
  env.ANTHROPIC_API_KEY = "";
  env.ANTHROPIC_AUTH_TOKEN = "";
  env.CLAUDE_CODE_OAUTH_TOKEN = "";
}

export function isBedrockEnvKey(key: string): boolean {
  return key.startsWith("AWS_") || key.startsWith("ANTHROPIC_BEDROCK_");
}

export function resolveBedrockRegion(region?: string, profile = process.env.AWS_PROFILE): string {
  return [region, process.env.AWS_REGION, process.env.AWS_DEFAULT_REGION]
    .find(value => value && AWS_REGION_PATTERN.test(value)) || profileRegion(profile || "default") || "us-east-1";
}
