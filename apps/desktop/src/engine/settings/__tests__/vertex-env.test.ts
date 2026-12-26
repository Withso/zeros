import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock("../../env/login-shell-env", () => ({ loginShellEnv: () => shell.env }));

import { applyVertexEnv, isVertexEnvKey, vertexCredentialFileSignal, vertexRegion, vertexSignInMissing } from "../vertex-env";

let directory: string, gcloudFile: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "zeros-vertex-env-"));
  for (const key of Object.keys(process.env)) if (isVertexEnvKey(key)) vi.stubEnv(key, undefined);
  vi.stubEnv("HOME", directory);
  shell.env = {};
  mkdirSync(path.join(directory, ".config", "gcloud"), { recursive: true });
  gcloudFile = path.join(directory, ".config", "gcloud", "application_default_credentials.json");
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
      google_application_credentials: "/untrusted/service.json",
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: "1",
      ANTHROPIC_GOOGLE_CLOUD_BASE_URL: "https://untrusted.example.test",
      GOOGLE_CLIENT_ID: "the-app-under-development",
      GOOGLE_CLOUD_STORAGE_BUCKET: "the-app-under-development",
      ANTHROPIC_API_KEY: "synthetic-api-key",
      ANTHROPIC_AUTH_TOKEN: "synthetic-token",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth",
    };
    applyVertexEnv(env, true, { picked: true, project: "fixture-project", region: "eu" });
    expect(env).toEqual({
      CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "fixture-project", CLOUD_ML_REGION: "eu",
      GOOGLE_APPLICATION_CREDENTIALS: path.join(directory, "service.json"),
      GOOGLE_CLIENT_ID: "the-app-under-development",
      GOOGLE_CLOUD_STORAGE_BUCKET: "the-app-under-development",
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("uses the chosen region, then the environment, then global", () => {
    const region = (chosen?: string) => {
      const env: Record<string, string> = { VERTEX_REGION_CLAUDE_HAIKU_4_5: "us-east5" };
      vi.stubEnv("VERTEX_REGION_CLAUDE_HAIKU_4_5", "us-east5");
      applyVertexEnv(env, true, { picked: true, project: "fixture-project", region: chosen });
      return [vertexRegion(env), env.VERTEX_REGION_CLAUDE_HAIKU_4_5];
    };
    expect(region()).toEqual(["global", "us-east5"]);
    vi.stubEnv("CLOUD_ML_REGION", "europe-west1");
    expect(region()).toEqual(["europe-west1", "us-east5"]);
    // A region chosen in Zeros holds for every model.
    expect(region("eu")).toEqual(["eu", undefined]);
  });

  it("leaves the region of a setup made outside Zeros alone", () => {
    const env: Record<string, string> = {};
    applyVertexEnv(env, true);
    expect(env).not.toHaveProperty("CLOUD_ML_REGION");
    expect(vertexRegion(env)).toBe("us-east5");
  });

  it("accepts a key file named in the person's login shell", () => {
    const file = path.join(directory, "shell.json");
    shell.env = { GOOGLE_APPLICATION_CREDENTIALS: file };
    const env: Record<string, string> = { GOOGLE_APPLICATION_CREDENTIALS: "/untrusted/service.json" };
    applyVertexEnv(env, true, { picked: true, project: "fixture-project" });
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe(file);
    expect(vertexSignInMissing(undefined, "darwin")).toBe(true);
    writeFileSync(file, "{}");
    expect(vertexSignInMissing(undefined, "darwin")).toBe(false);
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
    writeFileSync(gcloudFile, "{}");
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
    writeFileSync(gcloudFile, "{}");
    expect(vertexSignInMissing(undefined, "darwin")).toBe(true);
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
    expect(vertexSignInMissing(undefined, "darwin")).toBe(false);
  });
});
