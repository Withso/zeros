import { afterEach, describe, expect, it, vi } from "vitest";
import { runFile } from "../../git/git-exec";
import { gitProcessOptions } from "../../git/git-process-options";
import { mergeSpawnEnv } from "../../settings/spawn-env";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  getLoginShellPath,
  resetLoginShellPathForTests,
} from "../../agents/adapters/shared/login-shell-path";
import { materializeMcpServerRegistration } from "../../agents/mcp-registration";
import { buildRunCommandEnv } from "../../pty/shell-setup";
import { buildSetupCommandEnv } from "../../git/setup-hooks";
import { completeAgentSpawnEnv } from "../../agents/adapters/shared/config-isolation";

afterEach(() => vi.unstubAllEnvs());

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

it("bypasses a loopback proxy for local tools but keeps the proxy and existing exclusions", async () => {
  const proxy = createServer((_request, response) => response.end("proxy"));
  const tool = createServer((_request, response) => response.end("local tool"));
  try {
    vi.stubEnv("http_proxy", await listen(proxy));
    vi.stubEnv("no_proxy", ".lower.invalid");
    vi.stubEnv("NO_PROXY", ".upper.invalid");
    const toolUrl = await listen(tool);
    const cwd = process.cwd();
    const contexts = [
      mergeSpawnEnv("", completeAgentSpawnEnv(undefined))!,
      await buildSetupCommandEnv({ workspaceId: "fixture", worktreePath: cwd, repoRoot: cwd, baseBranch: "main" }),
      await buildRunCommandEnv({ cwd, workspaceId: "fixture" }),
    ];
    for (const env of contexts) {
      expect((await runFile("/usr/bin/curl", ["-qfsS", "--max-time", "3", toolUrl], { env })).stdout).toBe("local tool");
      expect((await runFile("/usr/bin/curl", ["-qfsS", "--max-time", "3", "http://fixture.invalid/"], { env })).stdout).toBe("proxy");
      const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"];
      expect(env.NO_PROXY?.split(",")).toEqual([".upper.invalid", ...loopback]);
      expect(env.no_proxy?.split(",")).toEqual([".lower.invalid", ...loopback]);
    }
  } finally {
    proxy.close();
    tool.close();
  }
});

describe("Local admission at external process boundaries", () => {
  it("keeps Local admission out of provider login-shell initialization", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-local-shell-"));
    const shell = path.join(root, "shell");
    fs.writeFileSync(
      shell,
      '#!/bin/sh\nif [ -n "$ZEROS_LOCAL_DEVELOPMENT" ]; then echo /leaked-local; else echo /clean-local; fi\n',
      { mode: 0o700 },
    );
    vi.stubEnv("SHELL", shell);
    vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "1");
    vi.stubEnv("PATH", process.env.PATH);
    resetLoginShellPathForTests();
    try {
      expect(await getLoginShellPath()).toBe("/clean-local");
      expect(process.env.ZEROS_LOCAL_DEVELOPMENT).toBe("1");
    } finally {
      resetLoginShellPathForTests();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("strips explicit Local admission from managed MCP server overrides", () => {
    const server = materializeMcpServerRegistration(
      {
        name: "test",
        transport: "stdio",
        command: "node",
        env: { ZEROS_LOCAL_DEVELOPMENT: "1", SAFE: "kept" },
      },
      {},
    );
    expect(server).toMatchObject({ env: { SAFE: "kept" } });
    expect(
      "env" in server && server.env?.ZEROS_LOCAL_DEVELOPMENT,
    ).toBeUndefined();
  });
  it("does not give tools the ambient Local flag", async () => {
    vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "1");
    const result = await runFile(process.execPath, [
      "-e",
      "process.stdout.write(String('ZEROS_LOCAL_DEVELOPMENT' in process.env))",
    ]);
    expect(result.stdout).toBe("false");
    expect(process.env.ZEROS_LOCAL_DEVELOPMENT).toBe("1");
  });
  it("does not give tools an explicitly layered Local flag", async () => {
    const result = await runFile(
      process.execPath,
      [
        "-e",
        "process.stdout.write(String('ZEROS_LOCAL_DEVELOPMENT' in process.env))",
      ],
      { env: { ZEROS_LOCAL_DEVELOPMENT: "1" } },
    );
    expect(result.stdout).toBe("false");
  });
  it("strips Local from local Git/hook environments without changing other fields", () => {
    const env = {
      ZEROS_LOCAL_DEVELOPMENT: "1",
      ZEROS_INSTANCE: "checkout",
      PATH: "/usr/bin:/bin",
    };
    expect(gitProcessOptions(env).env).toEqual({
      ZEROS_INSTANCE: "checkout",
      PATH: "/usr/bin:/bin",
      LANGUAGE: "C",
    });
    expect(env.ZEROS_LOCAL_DEVELOPMENT).toBe("1");
  });
  it("cannot reintroduce Local through settings/caller layering", () => {
    const env = mergeSpawnEnv("", {
      ZEROS_LOCAL_DEVELOPMENT: "1",
      SAFE: "kept",
    });
    expect(env).toEqual({ SAFE: "kept" });
  });
  it("treats the launcher's legacy layout selection like Local admission", async () => {
    const env = { ZEROS_LOCAL_LAYOUT: "legacy", ZEROS_INSTANCE: "checkout", SAFE: "kept" };
    expect(gitProcessOptions(env).env).toEqual({ ZEROS_INSTANCE: "checkout", SAFE: "kept", LANGUAGE: "C" });
    expect(env.ZEROS_LOCAL_LAYOUT).toBe("legacy");
    expect(mergeSpawnEnv("", { ZEROS_LOCAL_LAYOUT: "legacy", SAFE: "kept" })).toEqual({ SAFE: "kept" });
    const server = materializeMcpServerRegistration(
      { name: "test", transport: "stdio", command: "node", env: { ZEROS_LOCAL_LAYOUT: "legacy", SAFE: "kept" } },
      {},
    );
    expect(server).toMatchObject({ env: { SAFE: "kept" } });
    expect("env" in server && server.env?.ZEROS_LOCAL_LAYOUT).toBeUndefined();
    vi.stubEnv("ZEROS_LOCAL_LAYOUT", "legacy");
    const result = await runFile(process.execPath, [
      "-e",
      "process.stdout.write(String('ZEROS_LOCAL_LAYOUT' in process.env))",
    ]);
    expect(result.stdout).toBe("false");
  });
});
