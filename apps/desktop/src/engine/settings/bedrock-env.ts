import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN, claudeUsesBedrock } from "@zeros/protocol/claude-bedrock";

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

/** Claude's user settings may override the launch environment. Project only
 * the non-secret route inputs used to map model IDs. */
export function claudeUserBedrockSettings(configDir?: string) {
  const file = path.join(configDir || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "settings.json");
  const config = readConfig(file);
  if (!config) return;
  try {
    const env = JSON.parse(config)?.env;
    if (!env || typeof env !== "object") return;
    const flag = env.CLAUDE_CODE_USE_BEDROCK;
    const region = typeof env.AWS_REGION === "string" && AWS_REGION_PATTERN.test(env.AWS_REGION) ? env.AWS_REGION : undefined;
    const profile = typeof env.AWS_PROFILE === "string" && AWS_PROFILE_PATTERN.test(env.AWS_PROFILE) ? env.AWS_PROFILE : undefined;
    return { enabled: flag == null ? undefined : claudeUsesBedrock(flag), region, profile };
  } catch {
    // The native probe can still report Claude's effective provider.
  }
}

/** Metadata only. Detect replacements, deletions and refreshes in place. */
export function bedrockCredentialFileSignal(): string {
  const aws = path.join(homedir(), ".aws");
  const ssoCache = path.join(aws, "sso", "cache");
  const signal = (file: string) => {
    try {
      const info = statSync(file, { throwIfNoEntry: false });
      return info ? [info.ino, info.size, info.mtimeMs, info.ctimeMs] : null;
    } catch {
      return null;
    }
  };
  let ssoFiles: string[] = [];
  try { ssoFiles = readdirSync(ssoCache).filter(name => name.endsWith(".json")).sort(); } catch { /* optional */ }
  return JSON.stringify([
    signal(awsConfigPath()),
    signal(process.env.AWS_SHARED_CREDENTIALS_FILE || path.join(aws, "credentials")),
    signal(ssoCache),
    ssoFiles.map(name => [name, signal(path.join(ssoCache, name))]),
  ]);
}

export function applyBedrockEnv(
  env: Record<string, string>,
  enabled: boolean,
  region?: string,
  profile?: string,
): void {
  if (!enabled) {
    if (claudeUsesBedrock(env.CLAUDE_CODE_USE_BEDROCK) || claudeUsesBedrock(process.env.CLAUDE_CODE_USE_BEDROCK))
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
