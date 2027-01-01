import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { App, Session } from "electron";
import { holdQuitFor } from "./quit-barrier";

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

/** What an ended process could lose is written within this time. Chromium doesn't say when local storage is. */
const SAVE_MS = 200;
const SAVE_LIMIT_MS = 2_000;

const REOPEN = `
while [ "$(ps -o ppid= -p $$ | tr -d ' ')" = "$1" ]; do sleep 0.1; done
for try in 1 2 3 4 5; do "$2" "$3" && exit 0; sleep 0.5; done
`;

/** Opens the app once this process is gone. */
function reopenAfterExit(bundle: string, open: string): void {
  spawn("/bin/sh", ["-c", REOPEN, "zeros-reopen", String(process.pid), open, bundle],
    { cwd: "/", detached: true, env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" }).on("error", () => { /* It stays closed. */ }).unref();
}

/** Lets a quit app go at once. macOS gives a click on its icon to the old process as long as that exists, and after the last
 *  window it can't answer any more. So everything is saved while our code still runs, and such a click opens the app again. */
export function installExitBound(app: App, logPath: string, options: {
  /** The installer closes and opens the app itself. */
  updating: () => boolean;
  /** The app to open again, or null where nothing can be opened. */
  bundle: string | null;
  open?: string;
  bound?: (logPath: string) => void;
  end?: () => void;
}): void {
  const sessions = new Set<Session>();
  let quitting = false, wanted = false, saved = false;
  app.on("session-created", created => sessions.add(created));
  holdQuitFor(async () => { quitting = true; }, () => { quitting = wanted = false; });
  app.on("activate", () => { wanted ||= quitting; });
  const save = () => [...sessions].map(async session => {
    session.flushStorageData();
    await session.cookies.flushStore();
  });
  app.on("will-quit", event => {
    if (saved || process.platform === "win32" || options.updating()) return;
    event.preventDefault();
    void Promise.race([Promise.allSettled([...save(), delay(SAVE_MS)]), delay(SAVE_LIMIT_MS)]).then(() => {
      saved = true;
      app.quit();
    });
  });
  app.once("quit", () => {
    if (!saved) {
      void Promise.allSettled(save());
      (options.bound ?? boundExit)(logPath);
      return;
    }
    if (wanted && options.bundle) reopenAfterExit(options.bundle, options.open ?? "/usr/bin/open");
    (options.end ?? (() => process.kill(process.pid, "SIGKILL")))();
  });
}
