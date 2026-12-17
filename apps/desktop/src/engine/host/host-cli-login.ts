import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

type Target = { provider: "claude" | "codex"; executable: string; home: string };
type Status = "signed-in" | "signed-out" | "unavailable" | "unverified";
const claudeStatus = z.object({ loggedIn: z.boolean() });

/** Host administration only. Run the owner's trusted binary outside the checkout.
 * Neither the controller nor a repository can supply the command, home or arguments. */
export async function discoverHostCliLogin(
  { provider, executable, home }: Target, signal?: AbortSignal,
): Promise<{ provider: Target["provider"]; status: Status }> {
  if (signal?.aborted) return { provider, status: "unverified" };
  if (process.platform === "win32" || !isAbsolute(executable) || !isAbsolute(home) ||
      (provider !== "claude" && provider !== "codex")) return { provider, status: "unavailable" };

  // npm launchers use /usr/bin/env node. Never inherit a checkout-controlled PATH.
  const nodeDir = dirname(process.execPath);
  const path = basename(process.execPath) === "node" && !nodeDir.includes(":")
    ? nodeDir + ":/usr/bin:/bin" : "/usr/bin:/bin";
  const args = provider === "claude" ? ["auth", "status", "--json"] : ["login", "status"];
  const cwd = await mkdtemp(join(await realpath(tmpdir()), "zeros-login-probe-"));
  try {
    const status = await new Promise<Status>(resolve => {
      const child = execFile(executable, args, {
        cwd, signal, timeout: 8_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, encoding: "utf8",
        env: { HOME: home, TMPDIR: cwd, PATH: path, LANG: "C", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      }, (error, stdout, stderr) => {
        if (error?.code === "ENOENT" || error?.code === "EACCES") return resolve("unavailable");
        if (signal?.aborted || (error && error.code !== 1)) return resolve("unverified");
        if (provider === "codex") {
          if (!error) return resolve("signed-in");
          return resolve(/^Not logged in$/m.test(stderr.trim()) ? "signed-out" : "unverified");
        }
        try {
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
