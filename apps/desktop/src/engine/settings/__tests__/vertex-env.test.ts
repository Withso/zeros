import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyVertexEnv, isVertexEnvKey, vertexCredentialFileSignal, vertexSignInMissing } from "../vertex-env";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "zeros-vertex-env-"));
  for (const key of Object.keys(process.env)) if (isVertexEnvKey(key)) vi.stubEnv(key, undefined);
  vi.stubEnv("HOME", directory);
  vi.stubEnv("CLOUDSDK_CONFIG", directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("Local Google Cloud route", () => {
  it("takes Google's variables from the computer, not the checkout, and clears Anthropic credentials", () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", path.join(directory, "service.json"));
    const env: Record<string, string> = {
      GOOGLE_APPLICATION_CREDENTIALS: "/untrusted/service.json",
      ANTHROPIC_VERTEX_BASE_URL: "https://untrusted.example.test",
      VERTEX_REGION_CLAUDE_HAIKU_4_5: "europe-west1",
      GOOGLE_CLOUD_QUOTA_PROJECT: "untrusted-project",
      GOOGLE_CLIENT_ID: "the-app-under-development",
      ANTHROPIC_API_KEY: "synthetic-api-key",
      ANTHROPIC_AUTH_TOKEN: "synthetic-token",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth",
    };
    applyVertexEnv(env, true, "fixture-project", "eu");
    expect(env).toEqual({
      CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "fixture-project", CLOUD_ML_REGION: "eu",
      GOOGLE_APPLICATION_CREDENTIALS: path.join(directory, "service.json"),
      GOOGLE_CLIENT_ID: "the-app-under-development",
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("uses the chosen region, then the environment, then global", () => {
    const env: Record<string, string> = {};
    applyVertexEnv(env, true, "fixture-project");
    expect(env.CLOUD_ML_REGION).toBe("global");
    vi.stubEnv("CLOUD_ML_REGION", "us-east5");
    applyVertexEnv(env, true, "fixture-project");
    expect(env.CLOUD_ML_REGION).toBe("us-east5");
    applyVertexEnv(env, true, "fixture-project", "us");
    expect(env.CLOUD_ML_REGION).toBe("us");
  });

  it("turns an inherited route off, and otherwise leaves the environment alone", () => {
    const env: Record<string, string> = { GOOGLE_CLOUD_PROJECT: "app-project" };
    applyVertexEnv(env, false);
    expect(env).toEqual({ GOOGLE_CLOUD_PROJECT: "app-project" });
    vi.stubEnv("CLAUDE_CODE_USE_VERTEX", "true");
    applyVertexEnv(env, false);
    expect(env.CLAUDE_CODE_USE_VERTEX).toBe("0");
  });

  it("notices a new Google sign-in, also one named in Claude's settings", () => {
    const before = vertexCredentialFileSignal();
    writeFileSync(path.join(directory, "application_default_credentials.json"), "{}");
    expect(vertexCredentialFileSignal()).not.toBe(before);
    const settings = { env: { GOOGLE_APPLICATION_CREDENTIALS: path.join(directory, "named.json") } };
    const named = vertexCredentialFileSignal(settings);
    writeFileSync(path.join(directory, "named.json"), "{}");
    expect(vertexCredentialFileSignal(settings)).not.toBe(named);
  });

  it("reports a missing sign-in only on a Mac, and only when nothing else can supply one", () => {
    expect(vertexSignInMissing(undefined, "darwin")).toBe(true);
    expect(vertexSignInMissing(undefined, "linux")).toBe(false);
    expect(vertexSignInMissing({ env: {}, gcpAuthRefresh: "gcloud auth login" }, "darwin")).toBe(false);
    expect(vertexSignInMissing({ env: { CLAUDE_CODE_SKIP_VERTEX_AUTH: "1" } }, "darwin")).toBe(false);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", path.join(directory, "gone.json"));
    writeFileSync(path.join(directory, "application_default_credentials.json"), "{}");
    expect(vertexSignInMissing(undefined, "darwin")).toBe(true);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
    expect(vertexSignInMissing(undefined, "darwin")).toBe(false);
  });
});
