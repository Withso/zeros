// Fixture `ssh` clients for carrier tests. Each is a small /bin/sh script
// written exclusively into a test folder, with every path baked in, so the
// carrier's own minimal environment is all it gets.

import * as fs from "node:fs";
import * as path from "node:path";

export const REPO_ROOT = path.resolve(__dirname, "../../../../..");
export const ATTACH_ENTRY = path.join(REPO_ROOT, "apps/desktop/src/engine/host/attach-entry.ts");

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function writeScript(file: string, body: string): string {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700, flag: "wx" });
  return file;
}

export interface FakeSsh {
  path: string;
  /** The argument vector of the last run, one entry per line, or null if it never ran. */
  argv(): string[] | null;
  /** The environment of the last run, as `env` printed it. */
  env(): string[] | null;
}

function recorded(dir: string, name: string): string[] | null {
  try {
    return fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Replays OpenSSH: writes the given standard error and exits with the given status. */
export function replayingSsh(dir: string, stderr: string, exitCode: number): FakeSsh {
  fs.writeFileSync(path.join(dir, "stderr.txt"), stderr, { flag: "wx" });
  const file = writeScript(path.join(dir, "ssh"), [
    `printf '%s\\n' "$@" > ${quote(path.join(dir, "argv.txt"))}`,
    `env > ${quote(path.join(dir, "env.txt"))}`,
    `cat ${quote(path.join(dir, "stderr.txt"))} >&2`,
    `exit ${exitCode}`,
  ].join("\n"));
  return { path: file, argv: () => recorded(dir, "argv.txt"), env: () => recorded(dir, "env.txt") };
}

/**
 * Stands in for ssh and the host's sshd together: runs the attach helper with
 * the profile its forced command names, whatever the client asked, exactly as
 * `restrict,command="…"` does, and offers the controller's request as
 * SSH_ORIGINAL_COMMAND, which the helper must ignore.
 */
export function relayingSsh(dir: string, profile: string, options: { askedProfile?: string } = {}): FakeSsh & { slow(on: boolean): void; waiting(): boolean } {
  // While "slow" exists, each run first says so and is held, as a slow network would, until the test releases it
  // (slow(false)) or a signal ends it: a stop can then land mid-admission. Held past 20 s, the run fails instead.
  const slow = path.join(dir, "slow");
  const waiting = path.join(dir, "waiting");
  const file = writeScript(path.join(dir, "ssh"), [
    `printf '%s\\n' "$@" > ${quote(path.join(dir, "argv.txt"))}`,
    `env > ${quote(path.join(dir, "env.txt"))}`,
    // Each nap runs in the background and is waited for, so SIGTERM ends this run at once, as it ends a real ssh.
    `if [ -e ${quote(slow)} ]; then`,
    `  : > ${quote(waiting)}; i=0`,
    `  while [ -e ${quote(slow)} ]; do`,
    `    if [ "$i" -ge 400 ]; then rm -f ${quote(waiting)}; exit 255; fi`,
    `    sleep 0.05 </dev/null >/dev/null 2>&1 & wait $!; i=$((i + 1))`,
    `  done`,
    `  rm -f ${quote(waiting)}`,
    `fi`,
    `cd ${quote(REPO_ROOT)} || exit 255`,
    `SSH_ORIGINAL_COMMAND=${quote(`--profile ${options.askedProfile ?? "/elsewhere"}`)} exec ${quote(process.execPath)} --import tsx ${quote(ATTACH_ENTRY)} --profile ${quote(profile)}`,
  ].join("\n"));
  return {
    path: file, argv: () => recorded(dir, "argv.txt"), env: () => recorded(dir, "env.txt"),
    slow: on => {
      fs.rmSync(waiting, { force: true });
      if (on) fs.writeFileSync(slow, "");
      else fs.rmSync(slow, { force: true });
    },
    waiting: () => fs.existsSync(waiting),
  };
}
