import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordRetry } from "../ci/test-retries.mjs";
import { runFolder } from "./shared-checks.mjs";

export function nativeCommand(args) {
  const drop = process.platform === "linux" && existsSync("/usr/bin/setpriv");
  return drop ? ["/usr/bin/setpriv", "--no-new-privs", "--ambient-caps=-all", "--inh-caps=-all", "--", process.execPath, ...args]
    : [process.execPath, ...args];
}

export async function runNative(config, resultFor) {
  const windows = process.platform === "win32";
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  let root, held, child, timer;
  let completed = false, cleaned = false, observed = {};
  function stop() {
    if (!child?.pid || child.exitCode !== null) return;
    if (windows) spawnSync(join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore", timeout: 12_000 });
    else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    if (windows) child.kill("SIGKILL");
  }

  try {
    if (process.argv.length !== 2 || !["linux", "darwin", "win32"].includes(process.platform)) throw Error();
    root = runFolder(process.platform, realpathSync.native(windows ? homedir() : tmpdir()), randomBytes(4).toString("hex"));
    mkdirSync(root, { mode: 0o700 });
    held = lstatSync(root, { bigint: true });
    const inherited = ["GITHUB_ACTIONS", "PATH", "USER", "LOGNAME", "SystemRoot", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)",
      "ProgramW6432", "ProgramData", "PROCESSOR_ARCHITECTURE", "COMPUTERNAME", "USERNAME", "USERDOMAIN", "ZEROS_TEST_OPENCODE_ARCHIVE",
      "ZEROS_TEST_BWRAP", "ZEROS_TEST_PORTABLE_PEER"];
    const env = { ...Object.fromEntries(inherited.filter(key => process.env[key]).map(key => [key, process.env[key]])),
      ZEROS_SHARED_RUN: root, HOME: root, TMPDIR: root, TMP: root, TEMP: root, TSX_DISABLE_CACHE: "1",
      ...(windows && { USERPROFILE: root, APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local") }) };
    const [command, ...args] = nativeCommand(["node_modules/vitest/vitest.mjs", "run", "--config", config]);
    child = spawn(command, args,
      { env, cwd, stdio: "ignore", windowsHide: true, detached: !windows });
    timer = setTimeout(stop, (env.GITHUB_ACTIONS === "true" ? 25 : 13) * 60_000);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    completed = await new Promise(resolve => {
      child.once("exit", code => resolve(code === 0));
      child.once("error", () => resolve(false));
    });
  } catch { stop(); }
  clearTimeout(timer);
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (held) try {
    const current = lstatSync(root, { bigint: true });
    if (!current.isDirectory() || current.dev !== held.dev || current.ino !== held.ino) throw Error();
    const retry = join(root, "retry.json");
    if (existsSync(retry)) {
      const { state, kind } = JSON.parse(readFileSync(retry, "utf8"));
      recordRetry(basename(config, ".config.mjs"), state === "passed",
        kind === "assertion failed" ? kind : "host check failed");
    }
    try { observed = JSON.parse(readFileSync(join(root, "checks.json"), "utf8")); } catch { observed = {}; }
    if (!windows) spawnSync("/bin/chmod", ["-R", "u+w", root], { stdio: "ignore", timeout: 10_000 });
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    cleaned = !existsSync(root);
  } catch { cleaned = false; }
  const report = resultFor(process.platform, observed, completed, cleaned);
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
