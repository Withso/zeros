import { spawnSync } from "node:child_process";
import fs, { existsSync } from "node:fs";
import { describe, it, expect, afterEach, vi } from "vitest";
import { setWorkspaceLinkResolver } from "../../env/workspace-identity";
import {
  buildOneShotArgs,
  buildPtyEnv,
  buildRepositoryScriptLaunch,
} from "../shell-setup";

// Include credentials whose names do not look secret: connection URLs, DSNs and agent sockets.
const PLANTED = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_PAT",
  "MY_DB_PASSWORD",
  "ZEROS_RELAY_URL",
  "ZEROS_SECRETS_FILE",
  "AWS_SECRET_ACCESS_KEY",
  "NPM_TOKEN",
  "DATABASE_URL",
  "REDIS_URL",
  "MONGODB_URI",
  "SENTRY_DSN",
  "CLOUD_API_URL",
  "SLACK_WEBHOOK_URL",
  "SSH_AUTH_SOCK",
  "KUBECONFIG",
  "MYSQL_PWD",
  "npm_config__authToken",
];
const ENGINE_INTERNAL_SECRETS = [
  // Context must be rebuilt from this terminal's owner, never its parent app.
  "ZEROS_WORKSPACE_CANONICAL_ID",
  "ZEROS_WORKSPACE_ROOT",
  "ZEROS_WORKSPACE_URL",
  "ZEROS_GITHUB_TOKEN",
  "ZEROS_LOCAL_WS_TOKEN",
  "ZEROS_CLOUD_TOKEN",
  "ZEROS_CLOUD_PORT",
  "ZEROS_DATA_DIR",
  "ZEROS_HOME",
  "ZEROS_SHARED_SECRETS_DIR",
  "ZEROS_USER_SETTINGS_DIR",
  "ZEROS_ACCOUNT_JWT_SECRET",
  "ZEROS_ACCOUNT_JWT_PUBLIC_KEY",
  "ZEROS_ACCOUNT_JWT_JWKS_URL",
  "ZEROS_ACCOUNT_JWT_ISSUER",
  "ZEROS_ACCOUNT_JWT_AUD",
  "ZEROS_ACCOUNT_JWT_ISS",
  "ZEROS_ACCOUNT_JWT_SKEW",
  "ZEROS_ACCOUNT_JWT_CONTRACT",
  "ZEROS_ACCOUNT_JWT_CLIENT_ID",
  "ZEROS_REQUIRE_ACCOUNT",
  "ZEROS_CLOUD_OWNER_SUB",
  "ZEROS_HOST_SUPERVISOR_RUNTIME",
  "ZEROS_HOST_SUPERVISOR_SCRIPT",
  "ZEROS_ZSR_SUPERVISOR_SCRIPT",
  "CONDUCTOR_API_TOKEN",
  "CONDUCTOR_INTERNAL_WORKSPACE_AUTH",
  "CONDUCTOR_FUTURE_SECRET",
  "ZEROS_GIT_AUTH_SOCKET",
  "ZEROS_GIT_AUTH_CONTEXT",
  "ZEROS_GIT_AUTH_PROTOCOL",
  "ZEROS_GIT_AUTH_HOST",
  "ZEROS_GIT_AUTH_HELPER",
  "ZEROS_GIT_AUTH_ASKPASS",
  "ZEROS_REAL_GIT_PATH",
  "ZEROS_REAL_GH_PATH",
];

describe("buildPtyEnv env scrubbing (remote = allowlist)", () => {
  afterEach(() => {
    for (const k of [...PLANTED, ...ENGINE_INTERNAL_SECRETS, "MY_SAFE_VAR"]) {
      delete process.env[k];
    }
  });

  it("remote shells get ONLY allowlisted vars — every secret is dropped (incl. URL/agent forms)", () => {
    for (const k of PLANTED) process.env[k] = "sensitive";
    process.env.MY_SAFE_VAR = "nope";
    const env = buildPtyEnv({ scrub: true });
    for (const k of PLANTED)
      expect(env[k], `${k} must be scrubbed`).toBeUndefined();
    // An innocuous unknown key distinguishes an allowlist from a denylist.
    expect(env.MY_SAFE_VAR).toBeUndefined();
    expect(env.PATH).toBeDefined();
    expect(env.HOME).toBeDefined();
    expect(env.TERM).toBe("xterm-256color");
    expect(env.ZEROS_TERMINAL).toBe("1");
  });

  it("local shells keep the full env (desktop parity)", () => {
    process.env.ANTHROPIC_API_KEY = "local-key";
    process.env.MY_SAFE_VAR = "keep";
    const env = buildPtyEnv();
    expect(env.ANTHROPIC_API_KEY).toBe("local-key");
    expect(env.MY_SAFE_VAR).toBe("keep");
    expect(buildPtyEnv({ scrub: false }).ANTHROPIC_API_KEY).toBe("local-key");
  });

  it("never exposes engine-owned authority, even to a full-parity shell", () => {
    for (const key of ENGINE_INTERNAL_SECRETS) {
      process.env[key] = "engine-secret";
    }
    const env = buildPtyEnv();
    for (const key of ENGINE_INTERNAL_SECRETS) {
      expect(env[key], `${key} must stay engine-private`).toBeUndefined();
    }
  });

  it("both local and remote shells shed the launching `pnpm run` context", () => {
    // PATH pruning is covered separately in launcher-env.test.ts.
    const launcher = {
      npm_execpath: "/usr/local/lib/pnpm.cjs",
      npm_lifecycle_event: "electron:dev",
      npm_config_verify_deps_before_run: "install",
      INIT_CWD: "/Users/me/zeros",
    };
    Object.assign(process.env, launcher);
    try {
      for (const env of [buildPtyEnv(), buildPtyEnv({ scrub: true })]) {
        for (const key of Object.keys(launcher)) {
          expect(
            env[key],
            `${key} must not follow the app into a shell`,
          ).toBeUndefined();
        }
      }
    } finally {
      for (const key of Object.keys(launcher)) delete process.env[key];
    }
  });
});

describe("buildPtyEnv sheds the dev-instance identity", () => {
  const INSTANCE = {
    ZEROS_LOCAL_DEVELOPMENT: "1",
    ZEROS_LOCAL_LAYOUT: "legacy",
    ZEROS_INSTANCE: "00000000-0000-0000-0000-000000000000-82d",
    ZEROS_INSTANCE_NAME: "zeros-coralline",
    ZEROS_VITE_PORT: "5261",
    ZEROS_ENGINE_BASE_PORT: "25293",
    ZEROS_DEV_NODE_EXECUTABLE: "/parent/toolchain/node",
    ELECTRON_RENDERER_URL: "http://localhost:5261",
  };

  afterEach(() => {
    for (const key of Object.keys(INSTANCE)) delete process.env[key];
  });

  it("drops every instance-scoped var, local and remote", () => {
    Object.assign(process.env, INSTANCE);
    for (const env of [buildPtyEnv(), buildPtyEnv({ scrub: true })]) {
      for (const key of Object.keys(INSTANCE)) {
        expect(
          env[key],
          `${key} describes the APP — it must not follow it into a shell`,
        ).toBeUndefined();
      }
    }
  });

  it("links the terminal's own workspace, never the parent app's", () => {
    process.env.ZEROS_WORKSPACE_URL = "zeros://local/w/1";
    const release = setWorkspaceLinkResolver((folder) => (folder.startsWith("/repo/wt") ? "zeros-dev://local/w/7" : null));
    try {
      expect(buildPtyEnv({ cwd: "/repo/wt/src", workspaceId: "ws-1" }).ZEROS_WORKSPACE_URL).toBe("zeros-dev://local/w/7");
      expect(buildPtyEnv({ cwd: "/elsewhere" }).ZEROS_WORKSPACE_URL).toBeUndefined();
      expect(buildPtyEnv().ZEROS_WORKSPACE_URL).toBeUndefined();
    } finally {
      release();
      delete process.env.ZEROS_WORKSPACE_URL;
    }
  });

  it("keeps the WORKTREE context, which is the whole point of the distinction", () => {
    Object.assign(process.env, INSTANCE);
    const env = buildPtyEnv({ cwd: "/repo/wt", workspaceId: "ws-1" });
    expect(env.ZEROS_WORKTREE_PATH).toBe("/repo/wt");
    expect(env.ZEROS_WORKSPACE_ID).toBe("ws-1");
    expect(env.ZEROS_TERMINAL).toBe("1");
  });

  it("drops inherited desktop auth selectors so nested Dev reloads the shared profile", () => {
    const parentAuth = {
      AUTH_PROVIDER: "workos",
      AUTH_DESKTOP_CLIENT_ID: "client_parent_desktop",
      AUTH_ISSUER: "https://api.workos.com/user_management/client_parent_web",
      AUTH_JWKS_URL: "https://api.workos.com/sso/jwks/client_parent_web",
      AUTH_AUDIENCE: "https://api.zeros.build",
      VITE_APP_BASE_URL: "https://app.zeros.build",
      VITE_CONTROL_PLANE_URL: "https://api.zeros.build",
      ZEROS_AUTH_PROVIDER: "workos",
    };
    const previousAuth = Object.fromEntries(
      Object.keys(parentAuth).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, parentAuth);
    try {
      for (const env of [buildPtyEnv(), buildPtyEnv({ scrub: true })]) {
        for (const key of Object.keys(parentAuth)) {
          expect(
            env[key],
            `${key} belongs to the parent app — nested Dev must reload ~/.zeros-dev/auth/alpha.env`,
          ).toBeUndefined();
        }
      }
    } finally {
      for (const [key, value] of Object.entries(previousAuth)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  // Packaged builds also export a channel, independent of the launcher instance variables.
  it("drops the CHANNEL, so a dev instance launched from a packaged app is its own app", () => {
    process.env.ZEROS_CHANNEL = "stable";
    try {
      for (const env of [buildPtyEnv(), buildPtyEnv({ scrub: true })]) {
        expect(
          env.ZEROS_CHANNEL,
          "the parent's channel must not decide the child's identity",
        ).toBeUndefined();
      }
    } finally {
      delete process.env.ZEROS_CHANNEL;
    }
  });
});

describe("buildOneShotArgs — terminal parity without leaking processes", () => {
  it("stays NON-interactive by default — the setup script must not source .zshrc", () => {
    // Setup keeps the non-interactive form so interactive dotfiles cannot widen its scrubbed environment.
    expect(buildOneShotArgs("/bin/zsh", "pnpm install")).toEqual([
      "-l",
      "-c",
      "pnpm install",
    ]);
    expect(buildOneShotArgs("/bin/bash", "pnpm install")).toEqual([
      "-l",
      "-c",
      "pnpm install",
    ]);
  });

  it("zsh + interactive: sources ~/.zshrc, with job control off", () => {
    const args = buildOneShotArgs("/bin/zsh", "pnpm dev", true);
    expect(args.slice(0, 4)).toEqual(["-l", "-i", "+m", "-c"]);
    expect(args).toContain("-i");
    expect(args).toContain("+m");
    // Without suppressing zlogout, a logout clear can erase the run log.
    expect(args.at(-1)).toMatch(/^unsetopt login /);
    expect(args.at(-1)).toMatch(/pnpm dev$/);
  });

  it("disables oh-my-zsh's updater in the PROLOGUE, not just via env", () => {
    // An oh-my-zsh update style can take precedence over the environment switch.
    const prologue = buildOneShotArgs("/bin/zsh", "pnpm dev", true).at(-1)!;
    expect(prologue).toContain("zstyle ':omz:update' mode disabled");
    for (const stmt of prologue.split(";").slice(0, -1)) {
      expect(stmt, stmt).toContain("2>/dev/null");
    }
  });

  it("zsh: recognized through a full path, a login-dash, or a version suffix", () => {
    expect(buildOneShotArgs("/opt/homebrew/bin/zsh", "x", true)).toContain(
      "-i",
    );
    expect(buildOneShotArgs("-zsh", "x", true)).toContain("-i");
    expect(buildOneShotArgs("/usr/local/bin/zsh-5.9", "x", true)).toContain(
      "-i",
    );
    expect(buildOneShotArgs("/usr/bin/zsh5", "x", true)).toContain("-i");
    expect(buildOneShotArgs("/usr/local/bin/bash5", "x", true)).toContain("-i");
    expect(buildOneShotArgs("/usr/bin/zshfoo", "x", true)).not.toContain("-i");
  });

  it("bash + interactive: job control disabled in-band", () => {
    // Bash requires set +m in the command rather than an argv flag.
    expect(buildOneShotArgs("/bin/bash", "pnpm dev", true)).toEqual([
      "-l",
      "-i",
      "-c",
      "set +m 2>/dev/null; pnpm dev",
    ]);
  });

  it("an unrecognized shell keeps the plain login form even when interactive", () => {
    expect(buildOneShotArgs("/usr/bin/fish", "pnpm dev", true)).toEqual([
      "-l",
      "-c",
      "pnpm dev",
    ]);
  });

  it("the user's command stays LAST, so the shell's exit code is the command's", () => {
    for (const shell of ["/bin/zsh", "/bin/bash", "/usr/bin/fish"]) {
      for (const interactive of [false, true]) {
        expect(
          buildOneShotArgs(shell, "pnpm build", interactive).at(-1),
        ).toMatch(/pnpm build$/);
      }
    }
  });
});

describe("buildOneShotArgs — setup input", () => {
  const prompt = 'printf "Continue? [y/N] "; if read answer; then echo "got:$answer"; else echo no-input; fi';

  it.each(["/bin/sh", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell)))(
    "%s: a prompt reads end-of-file even when input stays open",
    (shell) => {
      const args = buildOneShotArgs(shell, prompt, false, true);
      // Typed input would answer the prompt if the script could read it.
      const result = spawnSync(shell, ["-c", args.at(-1)!], { input: "y\n", encoding: "utf8", timeout: 5_000 });
      expect(result.stdout).toBe("Continue? [y/N] no-input\n");
      expect(spawnSync(shell, ["-c", prompt], { input: "y\n", encoding: "utf8", timeout: 5_000 }).stdout)
        .toBe("Continue? [y/N] got:y\n");
    },
  );

  it("keeps input by default and leaves non-POSIX shells unchanged", () => {
    expect(buildOneShotArgs("/bin/zsh", "pnpm dev", true).at(-1)).not.toContain("exec </dev/null");
    expect(buildOneShotArgs("/bin/bash", "pnpm install").at(-1)).toBe("pnpm install");
    expect(buildOneShotArgs("/opt/homebrew/bin/fish", "pnpm install", false, true).at(-1)).toBe("pnpm install");
  });
});

describe("buildRepositoryScriptLaunch — sh-syntax scripts never run under fish", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function onPlatform(platform: NodeJS.Platform, existing: readonly string[]) {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.spyOn(fs, "existsSync").mockImplementation((file) =>
      existing.includes(String(file)),
    );
  }

  it("keeps a zsh or bash login shell with its terminal-parity arguments", () => {
    onPlatform("darwin", ["/bin/zsh", "/bin/bash"]);
    for (const shell of ["/opt/homebrew/bin/zsh", "/bin/bash", "-zsh"]) {
      for (const interactive of [false, true]) {
        expect(buildRepositoryScriptLaunch("pnpm dev", interactive, false, shell)).toEqual({
          shell,
          args: buildOneShotArgs(shell, "pnpm dev", interactive),
        });
      }
    }
  });

  it("fish on macOS: zsh without login or rc startup, so the probed PATH stays as-is", () => {
    onPlatform("darwin", ["/bin/zsh", "/bin/bash"]);
    const script = 'if [ -n "$HOME" ]; then echo ok; fi';
    for (const interactive of [false, true]) {
      expect(
        buildRepositoryScriptLaunch(script, interactive, false, "/opt/homebrew/bin/fish"),
      ).toEqual({ shell: "/bin/zsh", args: ["-c", script] });
    }
  });

  it("fish or nushell elsewhere: bash, falling back to sh when bash is missing", () => {
    onPlatform("linux", ["/bin/bash"]);
    expect(buildRepositoryScriptLaunch("x", true, false, "/usr/bin/fish")).toEqual({
      shell: "/bin/bash",
      args: ["-c", "x"],
    });
    expect(buildRepositoryScriptLaunch("x", false, false, "/usr/bin/nu")).toEqual({
      shell: "/bin/bash",
      args: ["-c", "x"],
    });
    onPlatform("linux", []);
    expect(buildRepositoryScriptLaunch("x", false, false, "/usr/bin/fish")).toEqual({
      shell: "/bin/sh",
      args: ["-c", "x"],
    });
  });

  it("Setup input still reads end-of-file in the replacement shell", () => {
    onPlatform("darwin", ["/bin/zsh"]);
    expect(buildRepositoryScriptLaunch("pnpm install", false, true, "/opt/homebrew/bin/fish")).toEqual({
      shell: "/bin/zsh",
      args: ["-c", "exec </dev/null\npnpm install"],
    });
    expect(buildRepositoryScriptLaunch("pnpm install", false, true, "/bin/bash").args).toEqual(
      buildOneShotArgs("/bin/bash", "pnpm install", false, true),
    );
  });

  it("Windows: the shell of the Git that Zeros uses, never one from the PATH and never cmd, which stops at the first line", () => {
    const git = "C:\\Program Files\\Git", script = "pnpm install\npnpm build";
    onPlatform("win32", [`${git}\\cmd\\git.exe`]);
    vi.stubEnv("ProgramFiles", "C:\\Program Files");
    for (const shell of ["cmd.exe", "C:\\Windows\\System32\\bash.exe"]) for (const interactive of [false, true])
      expect(buildRepositoryScriptLaunch(script, interactive, false, shell)).toEqual({ shell: `${git}\\bin\\bash.exe`, args: ["-c", script] });
    expect(buildRepositoryScriptLaunch(script, false, true, "cmd.exe").args).toEqual(["-c", `exec </dev/null\n${script}`]);
  });
});
