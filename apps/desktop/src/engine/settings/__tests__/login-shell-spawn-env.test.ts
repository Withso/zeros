import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.ZEROS_LOGIN_SHELL_ENV = JSON.stringify({
    ZEROS_PROBE_TOOL: "ignored",
    TOOL_REGION: "from-shell",
    SHARED: "from-shell",
    CALLER: "from-shell",
    NODE_OPTIONS: "--require /tmp/hook.js",
    CLAUDE_CONFIG_DIR: "/tmp/other",
    CONDUCTOR_API_TOKEN: "shell-token",
    ANTHROPIC_API_KEY: "shell-key",
    ANTHROPIC_BASE_URL: "https://shell-gateway.example",
    HTTPS_PROXY: "http://proxy.example:8080",
  });
});

import { completeAgentSpawnEnv } from "../../agents/adapters/shared/config-isolation";
import { loginShellEnv, parseLoginShellEnv } from "../../env/login-shell-env";
import { mergeSpawnEnv } from "../spawn-env";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

describe("login-shell variables in agent spawn environments", () => {
  let dir: string;
  let userDir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "zeros-shell-env-"));
    userDir = mkdtempSync(path.join(tmpdir(), "zeros-shell-env-user-"));
    process.env.ZEROS_USER_SETTINGS_DIR = userDir;
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(dir, { recursive: true, force: true });
    rmSync(userDir, { recursive: true, force: true });
  });

  it("captures the courier once and keeps it out of the engine environment", () => {
    expect(process.env.ZEROS_LOGIN_SHELL_ENV).toBeUndefined();
    expect(loginShellEnv()).toEqual({
      TOOL_REGION: "from-shell",
      SHARED: "from-shell",
      CALLER: "from-shell",
      HTTPS_PROXY: "http://proxy.example:8080",
    });
    expect(completeAgentSpawnEnv({ ZEROS_LOGIN_SHELL_ENV: "{}" }).ZEROS_LOGIN_SHELL_ENV).toBeUndefined();
  });

  it("layers shell variables under Settings and the caller", () => {
    writeFileSync(path.join(userDir, "settings.toml"), `[env]\nSHARED = "from-settings"\n`, "utf8");
    expect(mergeSpawnEnv(dir, { CALLER: "from-caller" })).toEqual({
      TOOL_REGION: "from-shell",
      SHARED: "from-settings",
      CALLER: "from-caller",
      HTTPS_PROXY: "http://proxy.example:8080",
      NO_PROXY: "localhost,127.0.0.1,::1,[::1]",
      no_proxy: "localhost,127.0.0.1,::1,[::1]",
    });
  });

  it("keeps an agent route that the person's shell sets and Zeros does not manage", () => {
    const route = { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "fixture" };
    expect(parseLoginShellEnv(JSON.stringify(route))).toEqual(route);
  });

  it("drops malformed couriers and invalid names", () => {
    expect(parseLoginShellEnv("not json")).toEqual({});
    expect(parseLoginShellEnv("[1]")).toEqual({});
    expect(parseLoginShellEnv(JSON.stringify({ "BAD-NAME": "x", NUM: 1, NUL: "a\0b", OK: "y" }))).toEqual({ OK: "y" });
  });
});
