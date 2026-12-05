import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { openCloudEnvironment, sealCloudEnvironment } from "./environment-envelope.js";
import { sealLegacyEnvironmentForTest } from "./__fixtures__/legacy-environment-envelope.js";
import { CLOUD_ENVIRONMENT_LIMITS, CloudEnvironmentPatchSchema } from "./environment-contract.js";
import { openMcpMaterial } from "../mcp/envelope.js";

const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const binding = { organizationId: randomUUID(), userId: randomUUID(), repositoryId: "42", versionId: randomUUID(), revision: 1 };
const canary = 'synthetic-canary-"quoted"\nnext-line';
const material = { variables: { APP_SECRET: canary }, files: [{ path: ".env.local", content: `APP_SECRET=${canary}` }] };

it("encrypts values under an independent domain and recovers only the exact binding", () => {
  const envelope = sealCloudEnvironment(material, binding, keys);
  expect(JSON.stringify(envelope).includes(canary)).toBe(false);
  expect(openCloudEnvironment(envelope, binding, keys)).toEqual(material);
  expect(() => openMcpMaterial(envelope, { organizationId: binding.organizationId, ownerUserId: binding.userId, id: binding.versionId, revision: 1, purpose: "config" }, keys)).toThrow();
});

it.each(["organizationId", "userId", "repositoryId", "versionId", "revision"] as const)("rejects ciphertext substitution at %s", field => {
  const envelope = sealCloudEnvironment(material, binding, keys);
  const replacement = field === "revision" ? 2 : field === "repositoryId" ? "43" : randomUUID();
  expect(() => openCloudEnvironment(envelope, { ...binding, [field]: replacement }, keys)).toThrow();
});

it("retains old key versions and refuses missing keys or altered ciphertext", () => {
  const envelope = sealCloudEnvironment(material, binding, keys), rotated = { currentKeyVersion: 2, keys: { ...keys.keys, 2: randomBytes(32).toString("base64url") } };
  expect(openCloudEnvironment(envelope, binding, rotated)).toEqual(material);
  expect(() => openCloudEnvironment(envelope, binding, { ...rotated, keys: { 2: rotated.keys[2] } })).toThrow();
  const altered = { ...envelope, ciphertext: Buffer.alloc(Buffer.from(envelope.ciphertext, "base64url").length).toString("base64url") };
  expect(() => openCloudEnvironment(altered, binding, keys)).toThrow();
});

const historical = {
  variables: { OPENCODE_CONFIG_DIR: "reserved-fixture-value", opencode_config: "case-fixture", APP_SECRET: canary },
  files: [{ path: ".env.local", content: "OPENCODE_CONFIG_DIR=file-fixture\nORDINARY=value" }],
};

it("projects only newly reserved variables after authenticating a stored v1 version", () => {
  const envelope = sealLegacyEnvironmentForTest(historical, binding, keys);
  const original = { ...envelope };
  expect(openCloudEnvironment(envelope, binding, keys)).toEqual({ variables: { APP_SECRET: canary }, files: historical.files });
  expect(envelope).toEqual(original);
  expect(() => openCloudEnvironment(envelope, { ...binding, revision: 2 }, keys)).toThrow();
  expect(() => sealCloudEnvironment(historical, binding, keys)).toThrow("cloud_environment_reserved");
  expect(() => CloudEnvironmentPatchSchema.parse({ expectedRevision: 0, variables: historical.variables })).toThrow("cloud_environment_reserved");
});

it("projects Antigravity startup selectors from a stored v1 version and keeps Google application values", () => {
  const stored = {
    variables: {
      ANTIGRAVITY_GEMINI_DIR: "/fixture/gemini",
      AGY_CLI_FIXTURE_FLAG: "fixture",
      jetski_app_data_dir: "/fixture/jetski",
      GOOGLE_CLOUD_PROJECT: "fixture-project",
      APP_SECRET: canary,
    },
    files: [{ path: ".env.local", content: "ANTIGRAVITY_GEMINI_DIR=file-fixture\nGOOGLE_CLOUD_PROJECT=fixture-project" }],
  };
  const envelope = sealLegacyEnvironmentForTest(stored, binding, keys);
  expect(openCloudEnvironment(envelope, binding, keys)).toEqual({
    variables: { GOOGLE_CLOUD_PROJECT: "fixture-project", APP_SECRET: canary },
    files: stored.files,
  });
  expect(() => sealCloudEnvironment(stored, binding, keys)).toThrow("cloud_environment_reserved");
  expect(() => CloudEnvironmentPatchSchema.parse({ expectedRevision: 0, variables: { AGY_CLI_FIXTURE_FLAG: "x" } })).toThrow("cloud_environment_reserved");
});

it.each(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PATH", "GOOGLE_GEMINI_BASE_URL", "XDG_RUNTIME_DIR"])("preserves the existing rejection of %s in stored material", name => {
  const envelope = sealLegacyEnvironmentForTest({ ...historical, variables: { ...historical.variables, [name]: "fixture" } }, binding, keys);
  expect(() => openCloudEnvironment(envelope, binding, keys)).toThrow("cloud_environment_reserved");
});

it.each([
  { ...historical, variables: { OPENCODE_CONFIG_DIR: 3 } },
  { ...historical, variables: { OPENCODE_CONFIG_DIR: "x".repeat(CLOUD_ENVIRONMENT_LIMITS.valueBytes + 1) } },
  { ...historical, variables: { ...Object.fromEntries(Array.from({ length: CLOUD_ENVIRONMENT_LIMITS.variables }, (_, i) => ["V" + i, "x"])), OPENCODE_CONFIG_DIR: "x" } },
  { ...historical, files: [{ path: "../.env", content: "x" }] },
  { ...historical, extra: "x" },
])("validates the entire stored material before discarding a reserved name", invalid => {
  const envelope = sealLegacyEnvironmentForTest(invalid, binding, keys);
  expect(() => openCloudEnvironment(envelope, binding, keys)).toThrow(/cloud_environment_/);
});
