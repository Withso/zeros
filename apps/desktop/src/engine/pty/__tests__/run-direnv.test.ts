import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLoginShellRefresh, beginLoginShellRefresh, resetLoginShellPathForTests } from "../../agents/adapters/shared/login-shell-path";
import { DIRENV_BLOCKED_NOTICE } from "../../env/direnv";
import * as loginShell from "../../env/login-shell-env";
import { buildPtyEnv, buildRunCommandEnv } from "../shell-setup";

let root: string;
let workspace: string;
let bin: string;

function installDirenv(body: string): void {
  fs.writeFileSync(path.join(bin, "direnv"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-run-direnv-"));
  workspace = path.join(root, "repo");
  bin = path.join(root, "bin");
  fs.mkdirSync(workspace);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(workspace, ".envrc"), "export ZEROS_PROBE=1\n");
  const shell = path.join(root, "shell");
  fs.writeFileSync(shell, `#!/bin/sh\nprintf '%s\\n' "${bin}:/usr/bin:/bin"\n`, { mode: 0o755 });
  vi.stubEnv("SHELL", shell);
  vi.stubEnv("HOSTNAME", "box");
  vi.stubEnv("DIRENV_DIR", undefined);
  vi.stubEnv("ZEROS_PROBE", undefined);
  resetLoginShellPathForTests();
});

afterEach(() => {
  resetLoginShellPathForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([undefined, "0", "1"])("Terminal and Run keep only the user's Mac certificate setting (%s)", async value => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.stubEnv("ZEROS_PTY_HOST_RUNTIME_ELECTRON", "1");
  vi.stubEnv("NODE_USE_SYSTEM_CA", "1");
  vi.stubEnv("SHELL_ONLY", undefined);
  vi.spyOn(loginShell, "loginShellEnv").mockReturnValue(
    loginShell.parseLoginShellEnv(JSON.stringify({ NODE_USE_SYSTEM_CA: value, SHELL_ONLY: "private" })),
  );

  const terminal = buildPtyEnv({ cwd: workspace });
  const run = await buildRunCommandEnv({ cwd: workspace, workspaceId: "fixture" });
  expect([terminal.NODE_USE_SYSTEM_CA, run.NODE_USE_SYSTEM_CA]).toEqual([value, value]);
  expect([terminal.SHELL_ONLY, run.SHELL_ONLY]).toEqual([undefined, undefined]);
  expect(buildPtyEnv({ scrub: true }).NODE_USE_SYSTEM_CA).toBeUndefined();
  expect(process.env.NODE_USE_SYSTEM_CA).toBe("1");
});

it("builds Run with the certificate setting from the pending shell, keeping engine trust separate", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  vi.stubEnv("ZEROS_PTY_HOST_RUNTIME_ELECTRON", "1");
  vi.stubEnv("NODE_USE_SYSTEM_CA", "1");
  vi.stubEnv("PATH", "/previous");
  const previous = loginShell.loginShellEnv();
  try {
    loginShell.replaceLoginShellEnv({});
    beginLoginShellRefresh();
    const run = buildRunCommandEnv({ cwd: workspace, workspaceId: "fixture" });
    const fresh = `${bin}:/usr/bin:/bin`;
    applyLoginShellRefresh({ path: fresh, variables: { NODE_USE_SYSTEM_CA: "0" }, confirmed: true });
    const env = await run;
    expect(env.PATH).toBe(fresh);
    expect(env.NODE_USE_SYSTEM_CA).toBe("0");
    expect(process.env.NODE_USE_SYSTEM_CA).toBe("1");
  } finally {
    loginShell.replaceLoginShellEnv(previous);
  }
});

describe.skipIf(process.platform === "win32")("Run and direnv", () => {
  it("adds an allowed .envrc's values to the Run environment", async () => {
    installDirenv(
      `printf '{"ZEROS_PROBE":"1","PATH":"%s/node_modules/.bin:%s","HOSTNAME":null,"ZEROS_WORKTREE_PATH":"/elsewhere","ZEROS_LOCAL_WS_TOKEN":"leak"}' "$PWD" "$PATH"`,
    );
    const notices: string[] = [];
    const env = await buildRunCommandEnv({
      cwd: workspace,
      workspaceId: "fixture",
      onNotice: (text) => notices.push(text),
    });
    expect(env.ZEROS_PROBE).toBe("1");
    expect(env.PATH).toBe(`${fs.realpathSync(workspace)}/node_modules/.bin:${bin}:/usr/bin:/bin`);
    expect(env.HOSTNAME).toBeUndefined();
    expect(env.ZEROS_WORKTREE_PATH).toBe(workspace);
    expect(env.ZEROS_LOCAL_WS_TOKEN).toBeUndefined();
    expect(env.FORCE_COLOR).toBe("1");
    expect(notices).toEqual([]);
  });

  it("reports a blocked .envrc once and loads nothing from it", async () => {
    installDirenv(
      `printf '{"DIRENV_DIR":"-%s"}' "$PWD"\nprintf 'direnv: error %s/.envrc is blocked. Run \`direnv allow\` to approve its content\\n' "$PWD" >&2\nexit 1`,
    );
    const notices: string[] = [];
    const env = await buildRunCommandEnv({
      cwd: workspace,
      workspaceId: "fixture",
      onNotice: (text) => notices.push(text),
    });
    expect(env.ZEROS_PROBE).toBeUndefined();
    expect(env.DIRENV_DIR).toBeUndefined();
    expect(notices).toEqual([DIRENV_BLOCKED_NOTICE]);
  });
});
