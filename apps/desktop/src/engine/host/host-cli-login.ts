import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { z } from "zod";
import type { SdkCredentialStore } from "@cursor/sdk";
import { antigravitySupportsUsage } from "../agents/adapters/antigravity/runtime";
import { parseAntigravityUsage, USAGE_MAX_STDOUT_BYTES, USAGE_TIMEOUT_MS } from "../agents/adapters/antigravity/usage";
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

/** Check only an explicitly selected SDK store. A saved key says nothing about live quota or model access. */
export async function discoverHostCursorLogin(store: SdkCredentialStore, signal?: AbortSignal): Promise<{
  provider: "cursor"; status: "configured" | "not-configured" | "unverified";
}> {
  const unknown = { provider: "cursor", status: "unverified" } as const;
  if (!store || signal?.aborted) return unknown;
  const stop = AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
  const probe = async () => {
    const { Cursor } = await import("@cursor/sdk");
    stop.throwIfAborted();
    const result = await Cursor.auth.status({ store });
    if (stop.aborted) return unknown;
    return { provider: "cursor", status: result.status === "logged-in" ? "configured" : "not-configured" } as const;
  };
  return new Promise(resolve => {
    const cancel = () => resolve(unknown);
    stop.addEventListener("abort", cancel, { once: true });
    void probe().then(resolve, cancel).finally(() => stop.removeEventListener("abort", cancel));
  });
}
