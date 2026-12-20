import { execFile } from "node:child_process";
import { closeSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { z } from "zod";
import { antigravitySupportsUsage } from "../agents/adapters/antigravity/runtime";
import { parseAntigravityUsage, USAGE_MAX_STDOUT_BYTES, USAGE_TIMEOUT_MS } from "../agents/adapters/antigravity/usage";
import { openBoundedFileSync, readBoundedUtf8DescriptorSync } from "../files/bounded-read-sync";
import { windowsProviderEnvironment } from "./windows-provider-env";
import { localWindowsPath } from "./windows-profile";
import { openCodeRuntime } from "../agents/adapters/opencode/runtime";

/**
 * `path`: the PATH a session gets, for a CLI that is a script; otherwise the
 * system folders. `homes`: where a session's providers keep their logins
 * (`hostProviderHomes`); HOME is always `home`.
 */
type Target = { executable: string; home: string; path?: string; homes?: Readonly<Record<string, string>> } & (
  | { provider: "claude" | "codex" }
  | { provider: "opencode" | "antigravity"; version: string }
);
type Status = "configured" | "not-configured" | "signed-in" | "signed-out" | "unavailable" | "unverified";
const claudeStatus = z.object({ loggedIn: z.boolean() });

const connections = z.array(z.object({
  id: z.string().min(1),
  connections: z.array(z.object({ type: z.literal("credential"), method: z.enum(["key", "oauth"]) })),
}));

function loginCommand(target: Target): string[] | undefined {
  switch (target.provider) {
    case "claude": return ["auth", "status", "--json"];
    case "codex": return ["login", "status"];
    // An older CLI can treat an unknown command as a prompt.
    case "antigravity": return antigravitySupportsUsage(target.version) ? ["usage", "--json"] : undefined;
    case "opencode": return target.version === openCodeRuntime.version ? ["auth", "list", "--format", "json", "--standalone"] : undefined;
  }
}

const windowsExecutables = {
  claude: ["claude.exe"], codex: ["codex.exe"], opencode: ["opencode.exe"], antigravity: ["agy.exe", "antigravity.exe"],
};

/** Direct native launch only. No command interpreter, inherited PATH,
 * caller-selected script, remote share or fallback to another profile. */
export function windowsLoginEnvironment(target: Target, scratch: string, system: string | undefined) {
  if (!localWindowsPath(target.executable) ||
      !windowsExecutables[target.provider]?.includes(win32.basename(target.executable).toLowerCase())) return undefined;
  return windowsProviderEnvironment(target.home, scratch, system);
}

/** Host administration only. Run the owner's trusted binary outside the checkout.
 * Neither the controller nor a repository can supply the command, home or arguments. */
export async function discoverHostCliLogin(
  selected: Target, signal?: AbortSignal,
): Promise<{ provider: Target["provider"]; status: Status }> {
  const target = { ...selected };
  const { provider, executable, home } = target;
  if (signal?.aborted) return { provider, status: "unverified" };
  const args = loginCommand(target);
  if (!isAbsolute(executable) || !isAbsolute(home) || !args)
    return { provider, status: "unavailable" };

  // npm launchers use /usr/bin/env node. Never inherit a checkout-controlled PATH.
  const nodeDir = dirname(process.execPath);
  const path = basename(process.execPath) === "node" && !nodeDir.includes(":")
    ? nodeDir + ":/usr/bin:/bin" : "/usr/bin:/bin";
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "zeros-login-probe-"));
  try {
    const launch = process.platform === "win32" ? windowsLoginEnvironment(target, cwd, process.env.SystemRoot) : { PATH: target.path || path };
    if (!launch) return { provider, status: "unavailable" };
    const status = await new Promise<Status>(resolve => {
      const child = execFile(executable, args, {
        cwd, signal, windowsHide: true, killSignal: "SIGKILL", encoding: "utf8",
        timeout: provider === "antigravity" ? USAGE_TIMEOUT_MS : 8_000,
        maxBuffer: provider === "antigravity" ? USAGE_MAX_STDOUT_BYTES : 64 * 1024,
        env: {
          ...launch, ...target.homes, HOME: home, TMPDIR: cwd, LANG: "C", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          ...(provider === "antigravity" && { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }),
          ...(provider === "opencode" && {
            OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
          }),
        },
      }, (error, stdout, stderr) => {
        if (error?.code === "ENOENT" || error?.code === "EACCES") return resolve("unavailable");
        if (signal?.aborted || (error && error.code !== 1)) return resolve("unverified");
        if (provider === "codex") {
          if (!error) return resolve("signed-in");
          return resolve(/^Not logged in$/m.test(stderr.trim()) ? "signed-out" : "unverified");
        }
        try {
          if (provider === "antigravity") {
            if (error) return resolve(stderr.trim() === "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in."
              ? "signed-out" : "unverified");
            parseAntigravityUsage(stdout);
            return resolve("signed-in");
          }
          if (provider === "opencode") {
            if (error) return resolve("unverified");
            const list = connections.parse(JSON.parse(stdout));
            return resolve(list.some(group => group.connections.length) ? "configured" : "not-configured");
          }
          const { loggedIn } = claudeStatus.parse(JSON.parse(stdout));
          resolve(loggedIn ? error ? "unverified" : "signed-in" : "signed-out");
        } catch {
          resolve("unverified");
        }
      });
      child.stdin?.end();
    });
    return { provider, status };
  } catch {
    return { provider, status: "unverified" };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

/** The backend a host's Cursor sessions use, which a saved login must be for. */
export const CURSOR_SDK_BACKEND = "https://api2.cursor.sh";
/** A saved Cursor login is far smaller than this. */
const CURSOR_LOGIN_MAX_BYTES = 64 * 1024;
const cursorLogin = z.object({
  version: z.literal(1), backendUrl: z.string(), apiKey: z.string().min(1), createdAtMs: z.number(),
  apiKeyExpiresAtMs: z.number().optional(), email: z.string().optional(),
});
/** As the Cursor SDK 1.5.6 compares backends: trimmed, without trailing slashes, its old API name as its current one. */
const cursorBackend = (url: string) => {
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed === "https://api.cursor.com" ? CURSOR_SDK_BACKEND : trimmed;
};

/**
 * Whether the Cursor SDK's own login store under `home` (`.cursor/sdk/auth.json`,
 * where `Cursor.auth.login` saves it) holds a login a session would use, as
 * the SDK 1.5.6 reads it: a regular file of its shape, unexpired, for this
 * backend. Read here without loading the SDK; nothing of it is returned.
 * "unverified" when the file is there but can't be read now. A saved key says
 * nothing about live quota or model access.
 */
export async function cursorSdkLoginStatus(home: string, now: number = Date.now(), backend: string = CURSOR_SDK_BACKEND):
  Promise<"configured" | "not-configured" | "unverified"> {
  let text: string;
  try {
    // One descriptor, opened without following a link anywhere below `home`, is both checked and read.
    const fd = openBoundedFileSync(join(home, ".cursor", "sdk", "auth.json"), home);
    try {
      text = readBoundedUtf8DescriptorSync(fd, CURSOR_LOGIN_MAX_BYTES);
    } finally { closeSync(fd); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EISDIR" || code === "EINVAL"
      ? "not-configured" : "unverified";
  }
  let saved: z.infer<typeof cursorLogin>;
  try {
    const parsed = cursorLogin.safeParse(JSON.parse(text));
    if (!parsed.success) return "not-configured";
    saved = parsed.data;
  } catch {
    return "not-configured";
  }
  if (saved.apiKeyExpiresAtMs !== undefined && saved.apiKeyExpiresAtMs <= now) return "not-configured";
  return cursorBackend(saved.backendUrl) === cursorBackend(backend) ? "configured" : "not-configured";
}
