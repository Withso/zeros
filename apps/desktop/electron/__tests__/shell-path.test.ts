import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hydrateShellPath, loginShellRefresh, loginShellVariables } from "../shell-path";

const directories: string[] = [];
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-dev-path-"));
  directories.push(directory);
  const working = path.join(directory, "working node");
  const broken = path.join(directory, "broken-node");
  for (const bin of [working, broken]) fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(working, "node"),
    "#!/bin/sh\nprintf 'working-node'\n",
    { mode: 0o700 },
  );
  fs.writeFileSync(path.join(broken, "node"), "#!/bin/sh\nexit 134\n", {
    mode: 0o700,
  });
  const env = {
    PATH: `${working}:${broken}:/usr/bin:/bin`,
    ZEROS_DEV_NODE_EXECUTABLE: path.join(working, "node"),
  };
  return {
    env,
    working,
    broken,
    loadShellPath: () => {
      env.PATH = `${broken}:/usr/bin:/bin:${working}`;
    },
  };
}

describe.skipIf(process.platform === "win32")(
  "desktop shell PATH hydration",
  () => {
    function fakeShell(body: string) {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-login-shell-"));
      directories.push(directory);
      const shell = path.join(directory, "shell");
      fs.writeFileSync(shell, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
      return shell;
    }
    const printPath = (value: string) =>
      `printf '_SHELL_ENV_DELIMITER_\\033[32mHOME=/h\\033[0m\\nPATH=${value}\\033(B\\n_SHELL_ENV_DELIMITER_'`;

    it("starts with only this shell's saved folders, then publishes fresh folders and variables together", async () => {
      const shell = fakeShell(`printf '_SHELL_ENV_DELIMITER_PATH=/previous:/usr/bin\\nTOOL_REGION=private\\n_SHELL_ENV_DELIMITER_'`);
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-path-cache-"));
      directories.push(cacheDir);
      const env = { PATH: "/usr/bin" };
      const options = { development: false, env, shells: [shell], cacheDir };
      await hydrateShellPath(options);
      expect(env.PATH).toBe("/previous:/usr/bin");
      const [file] = fs.readdirSync(cacheDir);
      expect(JSON.parse(fs.readFileSync(path.join(cacheDir, file!), "utf8"))).toEqual(["/previous", "/usr/bin"]);

      env.PATH = "/usr/bin";
      const next = fakeShell(printPath("/different"));
      await hydrateShellPath({ ...options, shells: [next] });
      expect(env.PATH).toBe("/different");

      env.PATH = "/usr/bin";
      fs.writeFileSync(shell, `#!/bin/sh\nprintf '_SHELL_ENV_DELIMITER_PATH=/new:%s\\nTOOL_REGION=fresh\\n_SHELL_ENV_DELIMITER_' "$PATH"\n`);
      await hydrateShellPath(options);
      expect(env.PATH).toBe("/previous:/usr/bin");
      expect(await loginShellRefresh()).toEqual({ path: "/new:/usr/bin", variables: { TOOL_REGION: "fresh" }, confirmed: true });
      expect(env.PATH).toBe("/new:/usr/bin");
    });

    it("keeps the Mac user's inherited certificate setting before and after a cached launch refresh", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
      const shell = fakeShell(printPath("/usr/bin"));
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-path-cache-"));
      directories.push(cacheDir);
      const env = { PATH: "/usr/bin", NODE_USE_SYSTEM_CA: "0" };
      const options = { development: false, env, shells: [shell], cacheDir };
      await hydrateShellPath(options);
      await hydrateShellPath(options);
      const initial = loginShellVariables();
      const refreshed = await loginShellRefresh();
      expect(refreshed?.variables.NODE_USE_SYSTEM_CA).toBe("0");
      expect(initial.NODE_USE_SYSTEM_CA).toBe("0");
    });

    it("saves and updates only absolute folders from a mixed PATH without changing the live answer", async () => {
      const shell = fakeShell(printPath("~/bin:/first:/usr/bin:"));
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-path-cache-"));
      directories.push(cacheDir);
      const env = { PATH: "/usr/bin" };
      const options = { development: false, env, shells: [shell], cacheDir };
      await hydrateShellPath(options);
      expect(env.PATH).toBe("~/bin:/first:/usr/bin:");
      const [file] = fs.readdirSync(cacheDir);
      expect(file).toBeDefined();
      const saved = () => JSON.parse(fs.readFileSync(path.join(cacheDir, file!), "utf8"));
      expect(saved()).toEqual(["/first", "/usr/bin"]);

      const fresh = "/new:./bin::/usr/bin:";
      fs.writeFileSync(shell, `#!/bin/sh\n${printPath(fresh)}\n`);
      await hydrateShellPath(options);
      expect(env.PATH).toBe("/first:/usr/bin");
      expect(await loginShellRefresh()).toMatchObject({ path: fresh, confirmed: true });
      expect(saved()).toEqual(["/new", "/usr/bin"]);
    });

    it("retains the last good folders after a timeout and never confirms a fallback", async () => {
      const shell = fakeShell(printPath("/good:/usr/bin"));
      const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-path-cache-"));
      directories.push(cacheDir);
      const options = { cacheDir, development: false, env: { PATH: "/usr/bin" }, shells: [shell, fakeShell(printPath("/fallback"))] };
      await hydrateShellPath(options);
      fs.writeFileSync(shell, "#!/bin/sh\nexec /bin/sleep 30\n");
      await hydrateShellPath({ ...options, timeoutMs: 150 });
      expect(await loginShellRefresh()).toMatchObject({ path: "/good:/usr/bin", confirmed: false });
      expect(options.env.PATH).toBe("/good:/usr/bin");
      const files = fs.readdirSync(cacheDir);
      expect(files).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(path.join(cacheDir, files[0]!), "utf8"))).toEqual(["/good", "/usr/bin"]);
    });

    it("reads the login shell PATH without blocking the main thread", async () => {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      const shell = fakeShell(`sleep 0.3; ${printPath("/opt/tools/bin:/usr/bin")}`);
      let ticked = false;
      setTimeout(() => { ticked = true; }, 20);
      const hydrated = hydrateShellPath({ development: false, env, shells: [shell] });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(ticked).toBe(true);
      await hydrated;
      expect(env.PATH).toBe("/opt/tools/bin:/usr/bin");
    });

    it.each([false, true])(
      "keeps Local admission out of the login shell without changing the process (Local=%s)",
      async (local) => {
        vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "1");
        const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", ZEROS_LOCAL_DEVELOPMENT: "1" };
        const shell = fakeShell(`printf '_SHELL_ENV_DELIMITER_PATH=local-%s\\n_SHELL_ENV_DELIMITER_' "\${ZEROS_LOCAL_DEVELOPMENT:-none}"`);
        await hydrateShellPath({ development: false, localDevelopment: local, env, shells: [shell] });
        expect(env.PATH).toBe(local ? "local-none" : "local-1");
        expect(env.ZEROS_LOCAL_DEVELOPMENT).toBe("1");
        expect(process.env.ZEROS_LOCAL_DEVELOPMENT).toBe("1");
      },
    );

    it("keeps the variables the login shell added, without session or Zeros-owned names", async () => {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/app-home" };
      const shell = fakeShell([
        "printf '_SHELL_ENV_DELIMITER_'",
        "printf 'HOME=/shell-home\\nPATH=/opt/bin\\nTOOL_TOKEN=a=b\\nEMPTY=\\n'",
        "printf 'SHLVL=1\\nPWD=/x\\n_=/usr/bin/env\\n_P9K_TTY=old\\nZEROS_CHANNEL=dev\\nELECTRON_RUN_AS_NODE=1\\n'",
        "printf 'ZSH_TMUX_AUTOSTARTED=true\\nMULTI=one\\ntwo\\nBASH_FUNC_f%%%%=() {  echo\\n}\\nLAST=1\\n'",
        "printf '_SHELL_ENV_DELIMITER_'",
      ].join("; "));
      await hydrateShellPath({ development: false, env, shells: [shell] });
      expect(env.PATH).toBe("/opt/bin");
      expect(env.HOME).toBe("/app-home");
      expect(env.TOOL_TOKEN).toBeUndefined();
      expect(loginShellVariables()).toEqual({ TOOL_TOKEN: "a=b", EMPTY: "", LAST: "1" });
    });

    it("tries the next shell when one fails, and keeps PATH when every shell fails", async () => {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      await hydrateShellPath({ development: false, env, shells: [fakeShell("exit 3"), fakeShell(printPath("/second"))] });
      expect(env.PATH).toBe("/second");
      await hydrateShellPath({ development: false, env, shells: [fakeShell("exit 3"), fakeShell("exit 4")] });
      expect(env.PATH).toBe("/second");
      expect(console.warn).toHaveBeenCalledOnce();
    });

    it("gives up on a login shell that never finishes", async () => {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      await hydrateShellPath({ development: false, env, shells: [fakeShell("exec sleep 30")], timeoutMs: 200 });
      expect(env.PATH).toBe("/usr/bin");
      expect(console.warn).toHaveBeenCalledOnce();
    });

    it("uses the account's shell first, then zsh and bash", async () => {
      const { loginShells } = await import("../shell-path");
      vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), shell: "/opt/fish" });
      expect(loginShells()).toEqual(["/opt/fish", "/bin/zsh", "/bin/bash"]);
      vi.spyOn(os, "userInfo").mockReturnValue({ ...os.userInfo(), shell: "/bin/zsh" });
      expect(loginShells()).toEqual(["/bin/zsh", "/bin/bash"]);
    });

    it("keeps the launched Dev Node ahead of a broken Node from login-shell initialization", async () => {
      const f = fixture();
      await hydrateShellPath({ ...f, development: true });
      expect(execFileSync("node", [], { env: f.env, encoding: "utf8" })).toBe(
        "working-node",
      );
      expect(
        f.env.PATH.split(":"),
        "keep other user CLIs and avoid duplicate entries",
      ).toEqual([f.working, f.broken, "/usr/bin", "/bin"]);
    });

    it("restores the Dev Node even when shell initialization changes PATH and then fails", async () => {
      const f = fixture();
      await hydrateShellPath({
        env: f.env,
        development: true,
        loadShellPath: () => {
          f.loadShellPath();
          throw new Error("shell initialization failed");
        },
      });
      expect(execFileSync("node", [], { env: f.env, encoding: "utf8" })).toBe(
        "working-node",
      );
      expect(console.warn).toHaveBeenCalledOnce();
    });

    it("leaves packaged and ordinary GUI launches on the user's shell PATH", async () => {
      const f = fixture();
      await hydrateShellPath({ ...f, development: false });
      expect(f.env.PATH).toBe(`${f.broken}:/usr/bin:/bin:${f.working}`);
      delete (f.env as NodeJS.ProcessEnv).ZEROS_DEV_NODE_EXECUTABLE;
      await hydrateShellPath({ ...f, development: true });
      expect(f.env.PATH).toBe(`${f.broken}:/usr/bin:/bin:${f.working}`);
    });

    it.each([
      "relative/node",
      "/missing/toolchain/node",
      "/usr/bin/sh",
      "/tmp/node\u0000",
    ])("ignores an unusable runtime hint: %s", async (executable) => {
      const f = fixture();
      f.env.ZEROS_DEV_NODE_EXECUTABLE = executable;
      await hydrateShellPath({ ...f, development: true });
      expect(f.env.PATH).toBe(`${f.broken}:/usr/bin:/bin:${f.working}`);
    });
  },
);
