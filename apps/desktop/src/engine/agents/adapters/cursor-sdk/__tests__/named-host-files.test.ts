import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentAdapterContext } from "../../../types";
import type { PreparedBoundary } from "../../../containment/types";
import type { CursorHostFiles } from "../host/host-client";
import { CursorSdkAdapter } from "../adapter";

const { createRuntimeSpy, createSpy, modelsListSpy, prewarmSpy } = vi.hoisted(() => ({
  createRuntimeSpy: vi.fn(), createSpy: vi.fn(), modelsListSpy: vi.fn(), prewarmSpy: vi.fn(),
}));

vi.mock("../host/host-client", async original => ({
  ...await original<typeof import("../host/host-client")>(),
  createCursorHostRuntime: createRuntimeSpy,
}));

/**
 * A remote host names the files Cursor's session host runs. The adapter
 * passes them to the host it creates, and gives the SDK the named ripgrep
 * and sandbox helper rather than any the engine's environment names.
 */
let root: string;
const files: CursorHostFiles = {
  script: "/package/cursor-host.cjs", runtime: "/package/node", sdkEntry: "/package/cursor.cjs",
  ripgrep: "/package/cursor-rg", sandbox: "/package/cursor-sandbox",
};

const ctx = (cursorHost?: CursorHostFiles): AgentAdapterContext => ({
  projectRoot: root, mcpServers: [], sessionDirRoot: path.join(root, "sessions"),
  emit: { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {} },
  ...(cursorHost ? { cursorHost: () => cursorHost } : {}),
});
const boundary = { status: { actor: "agent-code", backend: "none" } } as unknown as PreparedBoundary;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "zeros-cursor-named-files-")));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "engine"));
  // What the engine's own environment would otherwise hand the SDK.
  vi.stubEnv("CURSOR_RIPGREP_PATH", "/engine/rg");
  createSpy.mockReset().mockResolvedValue({ agentId: "agent-1", send: vi.fn(), close: vi.fn() });
  modelsListSpy.mockReset().mockResolvedValue([]);
  prewarmSpy.mockReset().mockResolvedValue({ prewarmed: true });
  createRuntimeSpy.mockReset().mockImplementation(() => ({
    module: { Agent: { create: createSpy, resume: vi.fn(), list: vi.fn() }, Cursor: { models: { list: modelsListSpy } }, platform: { prewarm: prewarmSpy } },
    dispose: vi.fn(async () => {}),
  }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("runs a session on the files a host names, with its ripgrep and sandbox helper", async () => {
  const adapter = new CursorSdkAdapter(ctx(files));
  await adapter.newSession({ cwd: root, env: { CURSOR_API_KEY: "key", CURSOR_SANDBOX: "1" }, executionBoundary: boundary });
  expect(createRuntimeSpy).toHaveBeenCalledWith(expect.objectContaining({
    files, env: expect.objectContaining({ CURSOR_RIPGREP_PATH: "/package/cursor-rg" }),
  }));
  expect(createSpy.mock.calls[0][0].local.sandboxOptions).toEqual({ enabled: true, binaryPath: "/package/cursor-sandbox" });
  await adapter.dispose();
});

it("keeps Local's lookups when nothing is named", async () => {
  const adapter = new CursorSdkAdapter(ctx());
  await adapter.newSession({ cwd: root, env: { CURSOR_API_KEY: "key", CURSOR_SANDBOX: "1" }, executionBoundary: boundary });
  const [options] = createRuntimeSpy.mock.calls[0]!;
  expect(options).not.toHaveProperty("files");
  expect(options.env.CURSOR_RIPGREP_PATH).toBe("/engine/rg");
  expect(createSpy.mock.calls[0][0].local.sandboxOptions).toEqual({ enabled: true });
  await adapter.dispose();
});
