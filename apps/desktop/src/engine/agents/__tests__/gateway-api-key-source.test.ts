import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentGateway } from "../gateway";
import { seedProviderCredentials } from "../provider-credentials";
import * as probes from "../probes";
import { cloudAgentManifest } from "../registry";
import { resolveBundledClaudeCli } from "../adapters/claude-sdk/binary-resolver";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";
import { applyUserProviderConfig } from "../../settings/provider-env";
import { opSettingsWriteRaw } from "../../settings/ops";
import { claudeSdkModel } from "@zeros/protocol/claude-route";
import { setupFreshSettingsDb } from "../../settings/__tests__/helpers/fresh-settings-db";

setupFreshSettingsDb();

const evaluateAuthProbe = probes.evaluateAuthProbe;
const empty = {
  claude: null,
  codex: null,
  cursor: null,
  cursorSubscription: null,
};
const providers = [
  ["claude", "ANTHROPIC_API_KEY"],
  ["codex", "OPENAI_API_KEY"],
  ["cursor", "CURSOR_API_KEY"],
] as const;
let directory: string;
let gateway: AgentGateway;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "zeros-api-key-source-"));
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", directory);
  for (const [, variable] of providers) vi.stubEnv(variable, "");
  seedProviderCredentials(empty);
  vi.spyOn(probes, "probeCliInstalled").mockResolvedValue(new Set());
  vi.spyOn(probes, "probeCliVersion").mockResolvedValue(null);
  vi.spyOn(probes, "evaluateAuthProbe").mockResolvedValue(false);
  vi.spyOn(probes, "latestAuthFileMtimeMs").mockResolvedValue(0);
  vi.spyOn(probes, "secretAccountFingerprint").mockResolvedValue(null);
  gateway = new AgentGateway({
    projectRoot: directory,
    executionBoundary: testExecutionBoundary(),
    events: {
      onSessionUpdate() {},
      onPermissionRequest() {},
      onQuestionRequest() {},
      onAgentStderr() {},
      onAgentExit() {},
    },
  });
  // This regression concerns credential selection, not provider account I/O.
  vi.spyOn(
    gateway as unknown as { fetchAccountInfo(): Promise<Map<string, never>> },
    "fetchAccountInfo",
  ).mockResolvedValue(new Map<string, never>());
});

afterEach(async () => {
  await gateway.dispose();
  seedProviderCredentials(empty);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

function select(provider: string, auth: "api-key" | "subscription") {
  opSettingsWriteRaw("user", `[providers.${provider}]\nauth = "${auth}"\n`);
}

async function agent(provider = "cursor") {
  return (await gateway.refreshRegistry()).find(
    (entry) => entry.id === provider,
  )!;
}

describe("registry API key source", () => {
  it.each(["environment", "profile", "missing profile", "Claude settings"])("reports Bedrock mode from the native status probe with %s, without attesting model access", async source => {
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", source === "Claude settings" ? undefined : path.join(directory, "claude-config"));
    vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("AWS_") && key !== "AWS_EC2_METADATA_DISABLED") vi.stubEnv(key, undefined);
    }
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", source === "Claude settings" ? "0" : "TRUE");
    vi.stubEnv("AWS_REGION", source === "environment" ? "eu-west-1" : "");
    vi.stubEnv("AWS_DEFAULT_REGION", "");
    vi.stubEnv("AWS_CONFIG_FILE", path.join(directory, "aws-config"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", path.join(directory, "aws-credentials"));
    vi.stubEnv("AWS_PROFILE", source === "environment" ? "" : "fixture");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "");
    if (source === "environment") {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-access");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret");
    } else if (source === "profile") {
      writeFileSync(path.join(directory, "aws-config"), "[profile fixture]\nregion = eu-west-1\n");
      writeFileSync(path.join(directory, "aws-credentials"), "[fixture]\naws_access_key_id = synthetic-access\naws_secret_access_key = synthetic-secret\n");
    }
    // Use only the pinned CLI and an isolated home. Even a missing profile
    // returns a successful Bedrock status; the first request resolves AWS auth.
    const binary = resolveBundledClaudeCli();
    expect(binary).toBeTruthy();
    writeFileSync(path.join(directory, "settings.toml"), `[providers.claude]\nexecutable_path = ${JSON.stringify(binary)}\n`);
    if (source === "Claude settings") {
      mkdirSync(path.join(directory, ".claude"));
      writeFileSync(path.join(directory, ".claude", "settings.json"), JSON.stringify({
        env: { CLAUDE_CODE_USE_BEDROCK: true, AWS_PROFILE: "fixture" },
      }));
      writeFileSync(path.join(directory, "aws-config"), "[profile fixture]\nregion = eu-west-1\n");
      // The native file still selects Bedrock with an API key configured in Zeros.
      writeFileSync(path.join(directory, "settings.toml"), `[providers.claude]\nauth = "api-key"\nexecutable_path = ${JSON.stringify(binary)}\n`);
      vi.stubEnv("AWS_PROFILE", "");
    }
    vi.mocked(probes.evaluateAuthProbe).mockImplementation((probe, runner) => {
      if (probe.kind !== "command" || probe.binary !== "claude" || !runner) return Promise.resolve(false);
      // Allow cold starts of the pinned executable when Vitest workers are busy.
      return evaluateAuthProbe(probe, {
        ...runner,
        run: (binary, args) => runner.run(binary, args, { timeoutMs: 15_000 }),
      });
    });
    const entry = await agent("claude");
    expect(entry).toMatchObject({ authenticated: true, bedrockRegion: source === "missing profile" ? "us-east-1" : "eu-west-1" });
    const projected = applyUserProviderConfig(directory, "claude", {}).env;
    expect(claudeSdkModel("claude-haiku-4-5", projected))
      .toBe(`${source === "missing profile" ? "us" : "eu"}.anthropic.claude-haiku-4-5-20251001-v1:0`);
    expect(JSON.stringify(entry)).not.toMatch(/synthetic-|fixture/);
    expect(cloudAgentManifest().some(row => "bedrockRegion" in row)).toBe(false);
  });

  it("keeps Bedrock selected after rejected inference and clears the failure on AWS refresh or a successful retry", async () => {
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(directory, "claude-config"));
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "yes");
    vi.stubEnv("AWS_REGION", "eu-west-1");
    vi.stubEnv("AWS_CONFIG_FILE", path.join(directory, "aws-config"));
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", path.join(directory, "aws-credentials"));
    // The native probe stays positive while the independently tracked AWS request is rejected.
    vi.mocked(probes.evaluateAuthProbe).mockImplementation(async probe =>
      probe.kind === "command" && probe.binary === "claude");
    expect(await agent("claude")).toMatchObject({ authenticated: true, bedrockRegion: "eu-west-1" });
    gateway.markAuthFailed("claude");
    expect(await agent("claude")).toMatchObject({ authenticated: false, bedrockRegion: "eu-west-1" });
    const ssoCache = path.join(directory, ".aws", "sso", "cache");
    mkdirSync(ssoCache, { recursive: true });
    for (const [index, file] of ["aws-credentials", "aws-config", ".aws/sso/cache/profile.json", ".aws/sso/cache/profile.json"].entries()) {
      writeFileSync(path.join(directory, file), `synthetic AWS refresh ${index}`);
      expect((await agent("claude")).authenticated).toBe(true);
      gateway.markAuthFailed("claude");
      expect((await agent("claude")).authenticated).toBe(false);
    }
    gateway.markAuthOk("claude");
    expect((await agent("claude")).authenticated).toBe(true);
  });
  it("reports Google Cloud from the pinned Claude, and clears a rejected sign-in once Google's file changes", async () => {
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(directory, "claude-config"));
    vi.stubEnv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
    mkdirSync(path.join(directory, ".config", "gcloud"), { recursive: true });
    const file = path.join(directory, ".config", "gcloud", "application_default_credentials.json");
    writeFileSync(file, "{}");
    const binary = resolveBundledClaudeCli();
    writeFileSync(path.join(directory, "settings.toml"), [
      "[providers.claude]", 'auth = "cli"', "vertex = true", 'vertex_project = "fixture-project"', 'vertex_region = "eu"',
      `executable_path = ${JSON.stringify(binary)}`,
    ].join("\n"));
    vi.mocked(probes.evaluateAuthProbe).mockImplementation((probe, runner) => {
      if (probe.kind !== "command" || probe.binary !== "claude" || !runner) return Promise.resolve(false);
      return evaluateAuthProbe(probe, { ...runner, run: (command, args) => runner.run(command, args, { timeoutMs: 15_000 }) });
    });
    const entry = await agent("claude");
    expect(entry).toMatchObject({ authenticated: true, vertexRegion: "eu" });
    expect(entry).not.toHaveProperty("bedrockRegion");
    expect(JSON.stringify(entry)).not.toContain("fixture-project");
    expect(cloudAgentManifest().some(row => "vertexRegion" in row)).toBe(false);
    gateway.markAuthFailed("claude");
    expect(await agent("claude")).toMatchObject({ authenticated: false, vertexRegion: "eu" });
    writeFileSync(file, '{ "refreshed": true }');
    expect(await agent("claude")).toMatchObject({ authenticated: true, vertexRegion: "eu" });
  });
  it.each([true, false])("on a Mac, a missing Google sign-in counts only for a connection Zeros can see (picked in Zeros: %s)", async picked => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.stubEnv("HOME", directory);
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(directory, "claude-config"));
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
    writeFileSync(path.join(directory, "settings.toml"), `[providers.claude]\nauth = "cli"\n${picked ? 'vertex = true\nvertex_project = "fixture-project"\n' : ""}`);
    // Managed settings, for example, turn Google Cloud on inside Claude and may bring a sign-in.
    vi.mocked(probes.evaluateAuthProbe).mockImplementation(async (probe, runner) => {
      if (probe.kind !== "command" || probe.binary !== "claude") return false;
      await runner?.run("/usr/bin/printf", ['{"loggedIn":true,"apiProvider":"vertex"}'], { timeoutMs: 5_000 });
      return true;
    });
    expect(await agent("claude")).toMatchObject({ authenticated: !picked, vertexRegion: picked ? "global" : "us-east5" });
  });
  it("uses the native provider verdict when it disagrees with the projected Bedrock route", async () => {
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    vi.mocked(probes.evaluateAuthProbe).mockImplementationOnce(async (probe, runner) => {
      expect(probe).toMatchObject({ kind: "command", args: ["auth", "status", "--json"] });
      await runner?.run("/usr/bin/printf", ['{"loggedIn":true,"apiProvider":"firstParty"}'], { timeoutMs: 5_000 });
      return true;
    });
    expect(await agent("claude")).not.toHaveProperty("bedrockRegion");
  });
  it.each(providers)(
    "reports an inherited %s key without exposing its value",
    async (provider, variable) => {
      select(provider, "api-key");
      vi.stubEnv(variable, "environment-fixture-key");
      const result = await agent(provider);
      expect(result).toMatchObject({
        authenticated: true,
        apiKeySource: "environment",
      });
      expect(JSON.stringify(result)).not.toContain("environment-fixture-key");
    },
  );

  it("recognizes Cursor's legacy API default without an explicit method", async () => {
    vi.stubEnv("CURSOR_API_KEY", "environment-fixture-key");
    expect(await agent()).toMatchObject({
      authenticated: true,
      apiKeySource: "environment",
    });
  });

  it.each(providers)(
    "reports the saved %s key that overrides the environment",
    async (provider, variable) => {
      select(provider, "api-key");
      vi.stubEnv(variable, "environment-fixture-key");
      seedProviderCredentials({
        ...empty,
        [provider]: { apiKey: "saved-fixture-key" },
      });
      const result = await agent(provider);
      expect(result).toMatchObject({
        authenticated: true,
        apiKeySource: "saved",
      });
      expect(JSON.stringify(result)).not.toContain("fixture-key");
    },
  );

  it("does not report an ambient key after explicit removal", async () => {
    vi.stubEnv("CURSOR_API_KEY", "environment-fixture-key");
    seedProviderCredentials({ ...empty, authMethods: { cursor: "apiKey" } });
    expect(await agent()).toMatchObject({
      authenticated: false,
      apiKeySource: "none",
    });
  });

  it("does not mislabel a subscription credential as a pasted API key", async () => {
    select("cursor", "subscription");
    vi.stubEnv("CURSOR_API_KEY", "environment-fixture-key");
    seedProviderCredentials({
      ...empty,
      cursorSubscription: { apiKey: "subscription-fixture-key" },
    });
    const result = await agent();
    expect(result.authenticated).toBe(true);
    expect(result.apiKeySource).toBeUndefined();
  });

  it("keeps key presence separate from a provider's authentication rejection", async () => {
    vi.stubEnv("CURSOR_API_KEY", "environment-fixture-key");
    expect((await agent()).authenticated).toBe(true);
    gateway.markAuthFailed("cursor");
    expect(await agent()).toMatchObject({
      authenticated: false,
      apiKeySource: "environment",
    });
  });

  it("never projects a Local key source into the cloud manifest", () => {
    vi.stubEnv("CURSOR_API_KEY", "environment-fixture-key");
    seedProviderCredentials({
      ...empty,
      cursor: { apiKey: "saved-fixture-key" },
    });
    for (const entry of cloudAgentManifest())
      expect(entry.apiKeySource).toBeUndefined();
    expect(JSON.stringify(cloudAgentManifest())).not.toContain("fixture-key");
  });
});
