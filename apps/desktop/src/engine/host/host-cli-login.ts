import { createPrivateDirectory } from "../env/private-directory";
import { execFile } from "node:child_process";
import { closeSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { z } from "zod";
import { antigravityHostTokenFile } from "../agents/adapters/antigravity/host";
import { antigravityHostFolder } from "./agent-settings";
import { SECURITY_PATH } from "./platform-secrets";
import { openBoundedFileSync, readBoundedUtf8DescriptorSync } from "../files/bounded-read-sync";
import { windowsProviderEnvironment } from "./windows-provider-env";
import { localWindowsPath } from "./windows-profile";
import { knowsOpenCode } from "./agent-releases";

/**
 * `path`: the PATH a session gets, for a CLI that is a script; otherwise the
 * system folders. `homes`: where a session's providers keep their logins
 * (`hostProviderHomes`); HOME is always `home`.
 */
type Target = { executable: string; home: string; path?: string; homes?: Readonly<Record<string, string>> } & (
  | { provider: "claude" | "codex" }
  | { provider: "opencode"; version: string }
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
    case "opencode": return knowsOpenCode(target.version) ? ["auth", "list", "--format", "json", "--standalone"] : undefined;
  }
}

const windowsExecutables = {
  claude: ["claude.exe"], codex: ["codex.exe"], opencode: ["opencode.exe"],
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
  const cwd = createPrivateDirectory("login-probe-");
  try {
    const launch = process.platform === "win32" ? windowsLoginEnvironment(target, cwd, process.env.SystemRoot) : { PATH: target.path || path };
    if (!launch) return { provider, status: "unavailable" };
    const status = await new Promise<Status>(resolve => {
      const child = execFile(executable, args, {
        cwd, signal, windowsHide: true, killSignal: "SIGKILL", encoding: "utf8",
        timeout: 8_000,
        maxBuffer: 64 * 1024,
        env: {
          ...launch, ...target.homes, HOME: home, TMPDIR: cwd, LANG: "C", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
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

const antigravityLogin = z.object({ token: z.object({ access_token: z.string().min(1) }) });

/**
 * Whether an Antigravity session here would find a sign-in, without starting
 * Antigravity or reading what a key store holds. On Linux it is the one in
 * Zeros' own folder alone. On a Mac Antigravity 1.5.23 keeps it in the login
 * Keychain, shared with the account's own.
 */
export async function antigravityLoginStatus(home: string, platform: NodeJS.Platform = process.platform, keychain: () => Promise<number> = antigravityKeychain):
  Promise<"configured" | "not-configured" | "unverified"> {
  if (platform === "darwin") {
    const found = await keychain();
    // `security` answers 44 for an entry that isn't there.
    if (found !== 44) return found === 0 ? "configured" : "unverified";
  }
  const folder = antigravityHostFolder(home);
  try {
    const fd = openBoundedFileSync(antigravityHostTokenFile(folder), folder);
    try {
      return antigravityLogin.safeParse(JSON.parse(readBoundedUtf8DescriptorSync(fd, SAVED_LOGIN_MAX_BYTES))).success ? "configured" : "not-configured";
    } finally { closeSync(fd); }
  } catch (error) {
    return error instanceof SyntaxError || missingFile(error) ? "not-configured" : "unverified";
  }
}

const antigravityKeychain = () => new Promise<number>(resolve => {
  execFile(SECURITY_PATH, ["find-generic-password", "-s", "gemini", "-a", "antigravity"], { timeout: 5_000, killSignal: "SIGKILL" },
    error => resolve(!error ? 0 : typeof error.code === "number" ? error.code : -1));
});

/** The backend a host's Cursor sessions use, which a saved login must be for. */
export const CURSOR_SDK_BACKEND = "https://api2.cursor.sh";
/** A saved login is far smaller than this. */
const SAVED_LOGIN_MAX_BYTES = 64 * 1024;
const missingFile = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP", "EISDIR", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");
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
 * backend. Read here without loading the SDK; the key goes to a session and
 * nowhere else. "unverified" when the file is there but can't be read now. A
 * saved key says nothing about live quota or model access.
 */
export function savedCursorLogin(home: string, now: number = Date.now(), backend: string = CURSOR_SDK_BACKEND):
  { status: "configured"; apiKey: string } | { status: "not-configured" | "unverified"; apiKey?: undefined } {
  let text: string;
  try {
    // One descriptor, opened without following a link anywhere below `home`, is both checked and read.
    const fd = openBoundedFileSync(join(home, ".cursor", "sdk", "auth.json"), home);
    try {
      text = readBoundedUtf8DescriptorSync(fd, SAVED_LOGIN_MAX_BYTES);
    } finally { closeSync(fd); }
  } catch (error) {
    return { status: missingFile(error) ? "not-configured" : "unverified" };
  }
  const none = { status: "not-configured" } as const;
  let saved: z.infer<typeof cursorLogin>;
  try {
    const parsed = cursorLogin.safeParse(JSON.parse(text));
    if (!parsed.success) return none;
    saved = parsed.data;
  } catch {
    return none;
  }
  if (saved.apiKeyExpiresAtMs !== undefined && saved.apiKeyExpiresAtMs <= now) return none;
  return cursorBackend(saved.backendUrl) === cursorBackend(backend) ? { status: "configured", apiKey: saved.apiKey } : none;
}
export const cursorSdkLoginStatus = async (...login: Parameters<typeof savedCursorLogin>) => savedCursorLogin(...login).status;
