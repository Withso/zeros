import { spawn } from "node:child_process";
import type { App, Session } from "electron";

/** A closed app normally ends within two seconds. */
export const EXIT_BOUND_MS = 5_000;

// The app is this shell's parent only while it runs. Afterwards its number can belong to another program.
const WATCH = `
sleep "$2"
[ "$(ps -o ppid= -p $$ | tr -d ' ')" = "$1" ] || exit 0
kill -9 "$1" && [ -n "$3" ] &&
  printf '[%s] WARN [Zeros] the closed app was still running after %s s and was ended\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >> "$3"
`;

/** Ends this process after `boundMs`, whatever it still waits for. Nothing inside it can: once the last window is closed,
 *  Electron waits for every file and name lookup under way, runs no more of our code, and swallows each click on the Dock. */
export function boundExit(logPath: string, boundMs = EXIT_BOUND_MS): void {
  if (process.platform === "win32") return;
  const watch = spawn("/bin/sh", ["-c", WATCH, "zeros-exit", String(process.pid), String(boundMs / 1000), logPath],
    { cwd: "/", detached: true, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" });
  watch.on("error", () => { /* The app ends as it did before. */ });
  watch.unref();
}

/** Starts that limit once nothing can keep the app open any more. */
export function installExitBound(app: App, logPath: string, bound = boundExit): void {
  const sessions = new Set<Session>();
  app.on("session-created", created => sessions.add(created));
  app.once("quit", () => {
    // Chromium saves these as it shuts down, which an ended process doesn't reach.
    for (const session of sessions) {
      try {
        session.flushStorageData();
        session.cookies.flushStore().catch(() => {});
      } catch { /* A session that is gone has nothing left to save. */ }
    }
    bound(logPath);
  });
}
