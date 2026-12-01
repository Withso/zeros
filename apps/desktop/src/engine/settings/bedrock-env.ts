import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/;

function profileRegion(profile: string): string | undefined {
  const file = process.env.AWS_CONFIG_FILE || path.join(homedir(), ".aws", "config");
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024 * 1024) return;
    const section = profile === "default" ? "default" : `profile ${profile}`;
    let selected = false;
    // Only the non-secret region is needed here. The CLI resolves credentials,
    // including SSO and credential_process, when it executes the prompt.
    const bytes = Buffer.alloc(info.size);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    for (const line of bytes.toString("utf8", 0, count).split(/\r?\n/)) {
      const header = /^\s*\[([^\]]+)\]/.exec(line);
      if (header) selected = header[1].trim().replace(/^profile "([^"]+)"$/, "profile $1") === section;
      else if (selected) {
        const region = /^\s*region\s*=\s*([^#;\s]+)/i.exec(line)?.[1];
        if (region && AWS_REGION_PATTERN.test(region)) return region;
      }
    }
  } catch {
    // Environment credentials do not require a shared configuration file.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function applyBedrockEnv(
  env: Record<string, string>,
  enabled: boolean,
  region?: string,
  profile?: string,
): void {
  if (!enabled) {
    if (env.CLAUDE_CODE_USE_BEDROCK || process.env.CLAUDE_CODE_USE_BEDROCK)
      env.CLAUDE_CODE_USE_BEDROCK = "0";
    return;
  }
  // A checkout cannot select an AWS credential process, profile or endpoint.
  for (const key of Object.keys(env)) {
    if (!key.startsWith("AWS_") && !key.startsWith("ANTHROPIC_BEDROCK_")) continue;
    const trusted = process.env[key];
    if (trusted === undefined) delete env[key];
    else env[key] = trusted;
  }
  env.CLAUDE_CODE_USE_BEDROCK = "1";
  const selectedProfile = profile || process.env.AWS_PROFILE;
  if (selectedProfile) env.AWS_PROFILE = selectedProfile;
  env.AWS_REGION = [region, process.env.AWS_REGION, process.env.AWS_DEFAULT_REGION]
    .find(value => value && AWS_REGION_PATTERN.test(value)) || profileRegion(selectedProfile || "default") || "us-east-1";
  env.ANTHROPIC_API_KEY = "";
  env.ANTHROPIC_AUTH_TOKEN = "";
  env.CLAUDE_CODE_OAUTH_TOKEN = "";
}
