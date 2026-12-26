// A Local connection change is re-derived through the same projection a new
// spawn uses, from the private host seed: API key → saved account → CLI login →
// replacement API key, each reaching the live execution without a reconnect.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_AUTH_ENV } from "../adapters/shared/provider-connection";
import { clearDesktopCredentials, seedProviderCredentials } from "../provider-credentials";
import { AgentGateway } from "../gateway";
import type { AgentAdapter, ProviderCredentialUpdate } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

const CONNECTION_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CONFIG_DIR",
];
const UNSET_PROFILES = { claude: null, codex: null, cursor: null };

function seed(selection: {
  method: "apiKey" | "account" | "cli";
  apiKey?: string;
  configDir?: string;
}) {
  expect(
    seedProviderCredentials({
      claude: selection.apiKey ? { apiKey: selection.apiKey } : null,
      codex: null,
      cursor: null,
      cursorSubscription: null,
      authMethods: { claude: selection.method },
      accountProfiles: selection.configDir
        ? {
            ...UNSET_PROFILES,
            claude: {
              id: "00000000-0000-4000-8000-00000000000b",
              revision: 1,
              state: "connected",
              configDir: selection.configDir,
            },
          }
        : UNSET_PROFILES,
    }),
  ).toBe(true);
}

afterEach(() => {
  seed({ method: "cli" });
  vi.unstubAllEnvs();
});

describe("Local provider connection projection", () => {
  it("leaves a running turn alone but pauses new work on a detached provider until reseeded", async () => {
    seed({ method: "apiKey", apiKey: "fixture" });
    const root = mkdtempSync(path.join(tmpdir(), "zeros-detached-provider-"));
    const gateway = new AgentGateway({
      projectRoot: root,
      executionBoundary: testExecutionBoundary(),
      events: {
        onSessionUpdate() {}, onPermissionRequest() {}, onQuestionRequest() {},
        onAgentStderr() {}, onAgentExit() {},
      },
    });
    const internals = gateway as unknown as {
      adapters: Map<string, AgentAdapter>;
      executionToAgent: Map<string, string>;
    };
    const cancel = vi.fn();
    const prompt = vi.fn(async () => {
      clearDesktopCredentials();
      return { response: { stopReason: "end_turn" } };
    });
    const listSessions = vi.fn(async () => ({ sessions: [] }));
    const forkProviderBinding = vi.fn();
    internals.adapters.set("claude", {
      agentId: "claude", prompt, cancel, listSessions, forkProviderBinding, dispose: async () => {},
    } as unknown as AgentAdapter);
    internals.executionToAgent.set("live", "claude");
    const send = () => gateway.prompt("claude", "live", [{ type: "text", text: "next" }]);
    try {
      await expect(send()).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(cancel).not.toHaveBeenCalled();
      await expect(send()).rejects.toMatchObject({ failure: { kind: "auth-required" } });
      expect(prompt).toHaveBeenCalledOnce();
      seed({ method: "account", configDir: "/selected" });
      expect(gateway.selectedAccountConnected("claude")).toBe(true);
      clearDesktopCredentials();
      expect(gateway.selectedAccountConnected("claude")).toBe(false);
      await expect.soft(gateway.listSessions("claude", { cwd: root })).rejects.toMatchObject({ failure: { kind: "auth-required" } });
      await expect.soft(gateway.forkProviderBinding("claude", {
        version: 1, providerId: "claude", kind: "native", resumeId: "saved-thread",
      }, { cwd: root })).rejects.toMatchObject({ failure: { kind: "auth-required" } });
      expect(listSessions).not.toHaveBeenCalled();
      expect(forkProviderBinding).not.toHaveBeenCalled();
      seed({ method: "cli" });
      expect(gateway.selectedAccountConnected("claude")).toBe(true);
      const previous = gateway.listSessions("claude", { cwd: root });
      clearDesktopCredentials();
      seed({ method: "apiKey", apiKey: "other-fixture" });
      await expect(previous).rejects.toThrow(/desktop/i);
      expect(listSessions).not.toHaveBeenCalled();
    } finally {
      await gateway.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hands the live execution exactly what a new spawn would receive", async () => {
    // The ambient shell must not leak into the projection under test.
    for (const name of CONNECTION_ENV) vi.stubEnv(name, undefined);
    seed({ method: "apiKey", apiKey: "first-fixture-key" });
    const gateway = new AgentGateway({
      projectRoot: "/tmp/zeros-connection-projection",
      executionBoundary: testExecutionBoundary(),
      events: {
        onSessionUpdate: () => {},
        onPermissionRequest: () => {},
        onQuestionRequest: () => {},
        onAgentStderr: () => {},
        onAgentExit: () => {},
      },
    });
    const updates: ProviderCredentialUpdate[] = [];
    const internals = gateway as unknown as {
      adapters: Map<string, AgentAdapter>;
      executionToAgent: Map<string, string>;
      executionToCwd: Map<string, string>;
      executionAuthFingerprint: Map<string, string>;
      executionConnectionSources: Map<string, { cwd: string; env: Record<string, string> }>;
      providerAuthConfigFingerprint: (agentId: string) => string;
    };
    internals.adapters.set("claude", {
      agentId: "claude",
      prompt: async () => ({ response: { stopReason: "end_turn" } }),
      dispose: async () => {},
      capabilityPorts: {
        runtimeConfiguration: {
          updateCredentials: async (update: ProviderCredentialUpdate) => {
            updates.push(update);
          },
        },
      },
    } as unknown as AgentAdapter);
    internals.executionToAgent.set("live", "claude");
    internals.executionToCwd.set("live", "/tmp/zeros-connection-projection");
    internals.executionAuthFingerprint.set("live", internals.providerAuthConfigFingerprint("claude"));
    const send = () => gateway.prompt("claude", "live", [{ type: "text", text: "next" }]);
    const blankedTokens = { ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" };
    try {
      await send();
      expect(updates).toHaveLength(0);

      seed({ method: "account", apiKey: "first-fixture-key", configDir: "/tmp/zeros-connection-projection/account-b" });
      await send();
      expect(updates.at(-1)?.env).toEqual({
        ANTHROPIC_API_KEY: "",
        ...blankedTokens,
        CLAUDE_CONFIG_DIR: "/tmp/zeros-connection-projection/account-b",
      });

      seed({ method: "cli", apiKey: "first-fixture-key" });
      await send();
      // Leaving the account removes its root: the CLI uses its own login.
      expect(updates.at(-1)?.env).toEqual({ ANTHROPIC_API_KEY: "", ...blankedTokens });
      expect(updates.at(-1)?.keys).toContain("CLAUDE_CONFIG_DIR");

      seed({ method: "apiKey", apiKey: "replacement-fixture-key" });
      await send();
      expect(updates.at(-1)?.env).toEqual({
        ANTHROPIC_API_KEY: "replacement-fixture-key",
        ...blankedTokens,
      });
      expect(updates).toHaveLength(3);

      const cwd = "/tmp/zeros-connection-projection";
      vi.stubEnv("AWS_REGION", "eu-west-1");
      vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", undefined);
      internals.executionConnectionSources.set("live", {
        cwd,
        env: { AWS_ENDPOINT_URL_BEDROCK_RUNTIME: "https://checkout-endpoint.invalid" },
      });
      seed({ method: "cli" });
      vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "yes");
      await send();
      expect(updates.at(-1)?.env).toMatchObject({ AWS_REGION: "eu-west-1", CLAUDE_CODE_USE_BEDROCK: "1" });
      expect(updates.at(-1)?.env).not.toHaveProperty("AWS_ENDPOINT_URL_BEDROCK_RUNTIME");
      expect(updates.at(-1)?.keys).toContain("AWS_ENDPOINT_URL_BEDROCK_RUNTIME");

      vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", undefined);
      vi.stubEnv("CLAUDE_CODE_USE_VERTEX", "1");
      vi.stubEnv("CLOUD_ML_REGION", "us");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", undefined);
      internals.executionConnectionSources.set("live", {
        cwd,
        env: { GOOGLE_APPLICATION_CREDENTIALS: "/checkout/service.json" },
      });
      await send();
      expect(updates.at(-1)?.env).toMatchObject({ CLOUD_ML_REGION: "us", CLAUDE_CODE_USE_VERTEX: "1" });
      expect(updates.at(-1)?.env).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
      expect(updates.at(-1)?.keys).toEqual(expect.arrayContaining(["GOOGLE_APPLICATION_CREDENTIALS", "CLAUDE_CODE_USE_BEDROCK"]));
    } finally {
      await gateway.dispose();
    }
  });

  it("tells a live Codex execution when its connection becomes an API key", async () => {
    for (const name of ["OPENAI_API_KEY", "CODEX_HOME", CODEX_AUTH_ENV]) vi.stubEnv(name, undefined);
    const seedCodex = (method: "apiKey" | "cli", apiKey?: string) =>
      expect(seedProviderCredentials({
        claude: null,
        codex: apiKey ? { apiKey } : null,
        cursor: null,
        cursorSubscription: null,
        authMethods: { codex: method },
        accountProfiles: UNSET_PROFILES,
      })).toBe(true);
    seedCodex("cli");
    const gateway = new AgentGateway({
      projectRoot: "/tmp/zeros-connection-projection",
      executionBoundary: testExecutionBoundary(),
      events: {
        onSessionUpdate: () => {},
        onPermissionRequest: () => {},
        onQuestionRequest: () => {},
        onAgentStderr: () => {},
        onAgentExit: () => {},
      },
    });
    const updates: ProviderCredentialUpdate[] = [];
    const internals = gateway as unknown as {
      adapters: Map<string, AgentAdapter>;
      executionToAgent: Map<string, string>;
      executionToCwd: Map<string, string>;
      executionAuthFingerprint: Map<string, string>;
      providerAuthConfigFingerprint: (agentId: string) => string;
    };
    internals.adapters.set("codex", {
      agentId: "codex",
      prompt: async () => ({ response: { stopReason: "end_turn" } }),
      dispose: async () => {},
      capabilityPorts: {
        runtimeConfiguration: {
          updateCredentials: async (update: ProviderCredentialUpdate) => {
            updates.push(update);
          },
        },
      },
    } as unknown as AgentAdapter);
    internals.executionToAgent.set("live", "codex");
    internals.executionToCwd.set("live", "/tmp/zeros-connection-projection");
    internals.executionAuthFingerprint.set("live", internals.providerAuthConfigFingerprint("codex"));
    const send = () => gateway.prompt("codex", "live", [{ type: "text", text: "Continue" }]);
    try {
      // The chat started without a connection; the user then adds a key.
      seedCodex("apiKey", "added-fixture-key");
      await send();
      expect(updates.at(-1)?.env).toEqual({
        OPENAI_API_KEY: "added-fixture-key",
        [CODEX_AUTH_ENV]: "api-key",
      });
      expect(updates.at(-1)?.keys).toContain(CODEX_AUTH_ENV);

      // Back to the device login: the marker is removed, not left behind.
      seedCodex("cli", "added-fixture-key");
      await send();
      expect(updates.at(-1)?.env).toEqual({ OPENAI_API_KEY: "" });
      expect(updates).toHaveLength(2);
    } finally {
      await gateway.dispose();
    }
  });
});
