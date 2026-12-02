import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyBedrockEnv } from "../bedrock-env";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "zeros-bedrock-env-"));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AWS_")) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("AWS_CONFIG_FILE", path.join(directory, "config"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Local Bedrock credential chain", () => {
  it("reads only the selected profile region without executing credential_process", () => {
    writeFileSync(path.join(directory, "config"), [
      "[default]", "region = us-east-2",
      '[profile "fixture profile"]', "region = eu-west-1",
      "credential_process = this-must-never-run",
      "sso_session = synthetic-sso",
    ].join("\n"));
    const env: Record<string, string> = {};
    applyBedrockEnv(env, true, undefined, "fixture profile");
    expect(env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1", AWS_PROFILE: "fixture profile", AWS_REGION: "eu-west-1",
    });
    expect(JSON.stringify(env)).not.toMatch(/credential_process|synthetic-sso/);
  });

  it("preserves ambient role, web identity, container and shared-file sources", () => {
    const chain = {
      AWS_PROFILE: "fixture",
      AWS_SHARED_CREDENTIALS_FILE: path.join(directory, "credentials"),
      AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/fixture",
      AWS_WEB_IDENTITY_TOKEN_FILE: path.join(directory, "token"),
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/fixture",
      AWS_SDK_LOAD_CONFIG: "1",
    };
    for (const [key, value] of Object.entries(chain)) vi.stubEnv(key, value);
    const env = { ...chain };
    applyBedrockEnv(env, true);
    expect(env).toMatchObject(chain);
  });

  it("uses explicit region, environment, then shared profile configuration", () => {
    writeFileSync(path.join(directory, "config"), "[default]\nregion = ap-southeast-2\n");
    const env: Record<string, string> = {};
    applyBedrockEnv(env, true);
    expect(env.AWS_REGION).toBe("ap-southeast-2");
    vi.stubEnv("AWS_DEFAULT_REGION", "eu-central-1");
    applyBedrockEnv(env, true);
    expect(env.AWS_REGION).toBe("eu-central-1");
    vi.stubEnv("AWS_REGION", "us-west-2");
    applyBedrockEnv(env, true, "eu-west-1");
    expect(env.AWS_REGION).toBe("eu-west-1");
  });

  it("uses host AWS credentials and clears competing Anthropic credentials", () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-host-access");
    const env = {
      AWS_ACCESS_KEY_ID: "synthetic-repository-access",
      AWS_CONFIG_FILE: "/untrusted/config",
      AWS_ENDPOINT_URL: "https://untrusted.example.test",
      ANTHROPIC_API_KEY: "synthetic-api-key",
      ANTHROPIC_AUTH_TOKEN: "synthetic-token",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth",
    };
    applyBedrockEnv(env, true);
    expect(env.AWS_ACCESS_KEY_ID).toBe("synthetic-host-access");
    expect(env.AWS_CONFIG_FILE).toBe(path.join(directory, "config"));
    expect(env).not.toHaveProperty("AWS_ENDPOINT_URL");
    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });
});
