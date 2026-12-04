import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import { seedProviderCredentials } from "../../../provider-credentials";
import { createAcpAdapter } from "../../acp";
import { antigravityApiKeyDir, GEMINI_KEY_SLOT } from "../launch";
import { antigravityProvider } from "../provider";

const fixtureKey = "fixture-device-key";
const agyFixture = `#!/usr/bin/env node
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { createInterface } = require("node:readline");

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.5.23\\n");
  return;
}
const profileFlag = args.indexOf("--gemini-dir");
const home = join(dirname(process.argv[1]), "home");
if (process.env.HOME !== home || process.env.APP_AGY_LABEL !== "fixture-ordinary") {
  process.exitCode = 1;
  return;
}
const geminiRoot = profileFlag === -1 ? join(process.env.HOME, ".gemini") : args[profileFlag + 1];
const state = join(geminiRoot, "antigravity-cli", "cache", "acp-auth-state.json");
const emit = (id, fields) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...fields }) + "\\n");

createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      emit(id, { result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });
      break;
    case "authenticate": {
      const key = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
      if (params.methodId !== "gemini-api-key" || key !== ${JSON.stringify(fixtureKey)}
          || args.some(arg => arg.includes(key)) || process.env.GOOGLE_GEMINI_BASE_URL) {
        emit(id, { error: { code: -32000, message: "Fixture authentication was not isolated" } });
        break;
      }
      mkdirSync(dirname(state), { recursive: true });
      writeFileSync(state, JSON.stringify({ methodId: params.methodId }));
      emit(id, { result: {} });
      break;
    }
    case "session/new": {
      const alternateSelectors = ["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS",
        "AGY_ADC_AUTH", "AGY_LLM_GATEWAY_URL", "ANTIGRAVITY_GEMINI_DIR", "JETSKI_OAUTH_TOKEN"];
      if (alternateSelectors.some(name => Object.hasOwn(process.env, name))
          || (profileFlag === -1 && Object.hasOwn(process.env, "GEMINI_API_KEY"))) {
        emit(id, { error: { code: -32000, message: "Fixture inherited an alternate provider selector" } });
        break;
      }
      const { methodId } = JSON.parse(readFileSync(state, "utf8"));
      const model = methodId === "gemini-api-key" ? "fixture-api-model" : "fixture-google-model";
      emit(id, { result: { sessionId: "fixture-session", configOptions: [
        { id: "model", type: "select", category: "model", name: "Model", currentValue: model,
          options: [{ value: model, name: model }] },
      ] } });
      break;
    }
    case "session/close":
      emit(id, { result: {} });
      break;
    default:
      emit(id, { error: { code: -32601, message: "Unexpected fixture RPC" } });
  }
});
`;

it.skipIf(process.platform === "win32").each([
  ["Google sign-in uses the original keyring profile", "google", "fixture-google-model"],
  ["CLI sign-in uses the original keyring profile", "cli", "fixture-google-model"],
  ["the saved API key uses an isolated profile", "api-key", "fixture-api-model"],
] as const)("%s through the Local adapter", async (_title, method, model) => {
  const root = await mkdtemp(join(tmpdir(), "zeros-antigravity-profile-"));
  const home = join(root, "home");
  const checkout = join(root, "checkout");
  const dataDir = join(root, "data");
  const cli = join(root, "agy.cjs");
  const statePath = join("antigravity-cli", "cache", "acp-auth-state.json");
  const googleState = join(home, ".gemini", statePath);
  const originalState = Buffer.from('{"methodId":"oauth-personal","fixture":true}\n');
  const emptyCredentials = { claude: null, codex: null, cursor: null, cursorSubscription: null };
  const adapter = createAcpAdapter({
    projectRoot: checkout,
    sessionDirRoot: join(root, "sessions"),
    mcpServers: [],
    emit: {
      onSessionUpdate() {}, onAgentStderr() {}, onAgentExit() {},
      onQuestionRequest() {}, onPermissionRequest() {},
    },
  }, antigravityProvider);

  try {
    await mkdir(dirname(googleState), { recursive: true });
    await mkdir(checkout);
    await writeFile(googleState, originalState);
    await writeFile(cli, agyFixture, { mode: 0o700 });
    vi.stubEnv("ZEROS_DATA_DIR", dataDir);
    expect(seedProviderCredentials({
      ...emptyCredentials,
      acp: {
        antigravity: {
          method, revision: randomUUID(), keys: { [GEMINI_KEY_SLOT]: fixtureKey },
        },
      },
    })).toBe(true);

    const { session } = await adapter.newSession({
      cwd: checkout,
      cliBinary: cli,
      env: {
        HOME: home,
        PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
        GEMINI_API_KEY: "fixture-repository-key",
        GOOGLE_API_KEY: "fixture-inherited-google-key",
        GOOGLE_GEMINI_BASE_URL: "https://fixture.invalid",
        GOOGLE_GENAI_USE_VERTEXAI: "fixture",
        GOOGLE_APPLICATION_CREDENTIALS: "/fixture/adc.json",
        AGY_ADC_AUTH: "fixture",
        AGY_LLM_GATEWAY_URL: "https://fixture.invalid",
        ANTIGRAVITY_GEMINI_DIR: "/fixture/alternate-profile",
        JETSKI_OAUTH_TOKEN: "fixture",
        APP_AGY_LABEL: "fixture-ordinary",
      },
    });

    expect(session.providerBinding).toMatchObject({ providerId: "antigravity", resumeId: "fixture-session" });
    expect(session.configOptions?.find(option => option.id === "model")).toMatchObject({
      currentValue: model,
    });
    expect(await readFile(googleState)).toEqual(originalState);
    const profile = antigravityApiKeyDir();
    if (method === "api-key") {
      expect((await stat(profile)).mode & 0o777).toBe(0o700);
      expect(JSON.parse(await readFile(join(profile, statePath), "utf8"))).toEqual({ methodId: "gemini-api-key" });
    } else {
      await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally {
    try {
      await adapter.dispose();
    } finally {
      seedProviderCredentials(emptyCredentials);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
});
