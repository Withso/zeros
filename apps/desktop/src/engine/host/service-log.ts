// The supervisor's own log: one line per event, never a key, phrase or
// token. It is kept in the profile's private `logs` folder, rotated at
// 1 MiB with three older files, and also reaches the system log where a
// user can write one: the journal through stderr, the macOS unified log
// through `logger`. Windows keeps only the file, as an Application event
// source needs an administrator to register.
import { spawnSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

export const SERVICE_LOG_FILE = "service.log";
export const SERVICE_LOG_LIMIT = 1024 * 1024;
export const SERVICE_LOG_KEEP = 3;

export interface ServiceLogDeps {
  platform?: NodeJS.Platform;
  now?: () => Date;
  stderr?: (text: string) => void;
  logger?: (tag: string, line: string) => void;
}

const systemLogger = (tag: string, line: string) => {
  spawnSync("/usr/bin/logger", ["-t", tag, "--", line], { stdio: "ignore", timeout: 5000 });
};

export function serviceLog(directory: string, tag: string, deps: ServiceLogDeps = {}) {
  const platform = deps.platform ?? process.platform;
  const file = path.join(directory, SERVICE_LOG_FILE);
  return (line: string) => {
    const text = `${(deps.now ?? (() => new Date()))().toISOString()} ${line.replace(/[\r\n]+/g, " ")}\n`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if ((lstatSync(file, { throwIfNoEntry: false })?.size ?? 0) + text.length > SERVICE_LOG_LIMIT) {
        rmSync(`${file}.${SERVICE_LOG_KEEP}`, { force: true });
        for (let i = SERVICE_LOG_KEEP - 1; i >= 1; i--) {
          try { renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch { /* not that many yet */ }
        }
        renameSync(file, `${file}.1`);
      }
      appendFileSync(file, text, { mode: 0o600 });
    } catch { /* the system log below still has it */ }
    if (platform === "linux") (deps.stderr ?? (t => process.stderr.write(t)))(text);
    else if (platform === "darwin") {
      try { (deps.logger ?? systemLogger)(tag, line); } catch { /* the file has it */ }
    }
  };
}
