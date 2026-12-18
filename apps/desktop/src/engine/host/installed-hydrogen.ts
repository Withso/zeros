import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { JsonRpcStdioClient } from "../agents/adapters/shared/jsonrpc";
import { spawnStdioAgent } from "../agents/adapters/shared/stdio-process";
import { requestAcpText } from "./dev-opencode";
import { type GenerateText, ProviderShutdownError } from "./text-turns";

const expected = [["model", "gemini-4-hydrogen"], ["thought_level", "low"]] as const;
const choice = z.object({ id: z.string(), currentValue: z.string(), options: z.array(z.object({ value: z.string() })) });
const unavailable = () => new Error("Hydrogen unavailable");

function current(options: unknown, key: string, value: string) {
  const items = z.array(z.unknown()).parse(options).filter(entry =>
    typeof entry === "object" && entry !== null && "id" in entry && entry.id === key);
  if (items.length !== 1) throw unavailable();
  const item = choice.parse(items[0]);
  if (!item.options.some(o => o.value === value)) throw unavailable();
  return item.currentValue === value;
}

export async function prepareHydrogen(options: unknown, change: (key: string, value: string) => Promise<unknown>) {
  for (const [key, value] of expected) {
    if (current(options, key, value)) continue;
    const response = await change(key, value);
    options = z.object({ configOptions: z.array(z.unknown()) }).parse(response).configOptions;
  }
  if (!expected.every(([key, value]) => current(options, key, value))) throw unavailable();
}

// A signed-in CLI needs its own configuration and the system Keychain utility.
// Run outside the checkout, with no native shell, checkout or controller access.
const policy = `
(version 1)
(allow default)
(deny process-exec)
(allow process-exec (literal (param "AGY")) (literal "/usr/bin/security"))
(deny file-read-data file-write*)
(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/Library")
  (subpath "/private/etc") (subpath "/private/var/db") (subpath "/dev")
  (literal (param "AGY")) (literal "/"))
(allow file-read* file-write* (subpath (param "TEMP")) (subpath (param "PROFILE")) (literal "/dev/null"))
`;

export function hydrogenCommandTurn(verified: () => string, ready?: () => void): GenerateText {
  let used = false;
  return async function* ({ signal, prompt, runCommand }) {
    if (process.platform !== "darwin" || !process.getuid?.() || !runCommand || used) throw unavailable();
    signal.throwIfAborted();
    const executable = verified();
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "-R=anchor apple generic and certificate leaf[subject.OU] = EQHXZ8M8AV",
      executable], { timeout: 5000, stdio: "ignore", env: { PATH: "/usr/bin:/bin" } });
    const home = userInfo().homedir;
    const profile = join(home, ".gemini", "antigravity-cli");
    if (realpathSync(profile) !== profile || verified() !== executable) throw unavailable();
    used = true;
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "zeros-agy-"));
    let proc: ReturnType<typeof spawnStdioAgent> | undefined;
    let text: string;
    try {
      proc = spawnStdioAgent({ command: "/usr/bin/sandbox-exec", cwd, args: [
        "-D", "AGY=" + executable, "-D", "TEMP=" + cwd, "-D", "PROFILE=" + profile, "-p", policy,
        executable, "acp", "--stdio", "--disable-telemetry", "--include-default-customizations=false",
      ], env: { HOME: home, TMPDIR: cwd, PATH: "/usr/bin:/bin", AGY_CLI_DISABLE_AUTO_UPDATE: "true" } });
      proc.child.stderr?.resume();
      const rpc = new JsonRpcStdioClient(proc.child, { strictFrames: true });
      proc.child.stdin?.on("error", () => rpc.close());
      const query = "Respond with exactly one plain JSON object and no markdown. Return {\"command\":\"...\"} for the host to run one workspace shell command. Do not invoke native tools. Task: " + JSON.stringify(prompt);
      text = await requestAcpText(rpc, cwd, query, signal, async (id, options) => {
        await prepareHydrogen(options, (configId, value) => rpc.request("session/set_config_option", { sessionId: id, configId, value }));
        ready?.();
      });
    } finally {
      try { await proc?.stop().catch(() => { throw new ProviderShutdownError(); }); }
      finally { rmSync(cwd, { force: true, recursive: true }); }
    }
    signal.throwIfAborted();
    const task = z.strictObject({ command: z.string().trim().min(1).max(8192) }).parse(JSON.parse(text));
    const result = await runCommand(task.command);
    signal.throwIfAborted();
    yield result.exitCode === 0 ? "Workspace command completed." : "Workspace command failed.";
  };
}
