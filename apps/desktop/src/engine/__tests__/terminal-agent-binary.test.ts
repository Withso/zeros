import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZerosEngine } from "../index";
import type { TransportClient } from "../transport/types";
import { createMessage, type ResolveAgentBinaryMessage } from "../types";
import { opSettingsWrite } from "../settings/ops";
import { setupFreshSettingsDb } from "../settings/__tests__/helpers/fresh-settings-db";

setupFreshSettingsDb();

const { handleResolveAgentBinary } = ZerosEngine.prototype as unknown as {
  handleResolveAgentBinary(
    this: { root: string },
    request: ResolveAgentBinaryMessage,
    client: TransportClient,
  ): Promise<void>;
};
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zeros-terminal-binary-"));
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function saveExecutable(agentId: string, path: string) {
  opSettingsWrite("user", { providers: { [agentId]: { executable_path: path } } });
}

async function resolve(agentId: string, kind: "local" | "cloud" = "local", configuredOnly = true) {
  const request = createMessage({
    type: "RESOLVE_AGENT_BINARY",
    source: "browser",
    agentId,
    ...(configuredOnly ? { configuredOnly: true } : {}),
  });
  const send = vi.fn();
  await handleResolveAgentBinary.call({ root }, request, { id: kind, kind, send, close: vi.fn() });
  expect(send).toHaveBeenCalledOnce();
  return send.mock.lastCall?.[0];
}

describe("terminal agent binary resolution", () => {
  it.each(["claude", "codex"])("uses the trusted existing %s path only on Local", async (agentId) => {
    saveExecutable(agentId, process.execPath);
    expect(await resolve(agentId)).toMatchObject({ path: process.execPath, resolvedVia: "override" });
    expect(await resolve(agentId, "cloud")).toMatchObject({ path: agentId, resolvedVia: "fallback" });
  });

  it.each(["~/bin/claude", "./build/claude", "claude-dev"])("ignores a nonabsolute saved executable (%s)", async (path) => {
    saveExecutable("claude", path);
    expect(await resolve("claude")).toMatchObject({ path: "claude", resolvedVia: "fallback" });
  });

  it("falls back on the next launch after the saved executable is deleted", async () => {
    const path = join(root, "Custom Claude");
    writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 });
    saveExecutable("claude", path);
    expect(await resolve("claude")).toMatchObject({ path, resolvedVia: "override" });
    rmSync(path);
    expect(await resolve("claude")).toMatchObject({ path: "claude", resolvedVia: "fallback" });
  });

  it("leaves binary discovery unchanged for older callers", async () => {
    saveExecutable("codex", process.execPath);
    expect(await resolve("codex", "local", false)).toMatchObject({ path: "codex", resolvedVia: "fallback" });
  });
});
