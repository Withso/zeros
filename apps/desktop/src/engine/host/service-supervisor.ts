// The supervisor a service manager starts at logon or boot, for a host
// profile and later a Cloud mirror. It runs the real program as a child and
// restarts it after every transient failure, forever and with back-off:
// Task Scheduler never restarts a task that exited, so only a permanent stop
// or the owner's stop may end the supervisor. It never handles the unlock
// key; the child loads that itself.
import { isPermanentServiceExit, SERVICE_EXIT } from "./service-exit";

export interface ServiceChild {
  /** The child's exit: its code, or `null` with the signal that killed it. */
  readonly exit: Promise<{ code: number | null; signal: string | null }>;
  /** Asks the child to stop gracefully. */
  stop(): void;
}

export interface SupervisorDeps {
  start(): ServiceChild;
  /** Whether the folder the child needs (profile or mirror) is present, as on a disk not yet mounted. */
  folderReady(): boolean;
  readMarker(): number | null;
  writeMarker(code: number): void;
  log(line: string): void;
  /** Resolves after `ms`, or early once `stop` aborts. */
  sleep(ms: number, stop: AbortSignal): Promise<void>;
  now(): number;
  /** Aborted when the owner or the manager stops the service. */
  stop: AbortSignal;
  /**
   * How to end on a permanent code. systemd keeps the code, which
   * RestartPreventExitStatus lists; launchd and Task Scheduler get 0, which
   * they never restart, and the marker records why.
   */
  permanentExit: "code" | "zero";
}

export const SUPERVISOR_FIRST_DELAY_MS = 30_000;
export const SUPERVISOR_MAX_DELAY_MS = 600_000;
export const FOLDER_FIRST_DELAY_MS = 5_000;
/** A child that ran this long before failing starts the back-off over. */
export const SUPERVISOR_STABLE_MS = 600_000;

export async function superviseService(deps: SupervisorDeps): Promise<number> {
  const permanent = (code: number) => deps.permanentExit === "code" ? code : SERVICE_EXIT.stopped;
  const marked = deps.readMarker();
  if (marked !== null) {
    deps.log(`stopped: exit ${marked} recorded earlier; clear it with host service start`);
    return permanent(marked);
  }
  for (let delay = FOLDER_FIRST_DELAY_MS; !deps.folderReady(); delay = Math.min(delay * 2, SUPERVISOR_MAX_DELAY_MS)) {
    if (delay === FOLDER_FIRST_DELAY_MS) deps.log("waiting for the folder");
    await deps.sleep(delay, deps.stop);
    if (deps.stop.aborted) return SERVICE_EXIT.stopped;
  }
  let delay = SUPERVISOR_FIRST_DELAY_MS;
  while (!deps.stop.aborted) {
    const started = deps.now();
    const child = deps.start();
    const onStop = () => child.stop();
    deps.stop.addEventListener("abort", onStop, { once: true });
    if (deps.stop.aborted) child.stop();
    let result;
    try { result = await child.exit; } finally { deps.stop.removeEventListener("abort", onStop); }
    if (deps.stop.aborted) {
      deps.log("stopped by request");
      return SERVICE_EXIT.stopped;
    }
    const { code, signal } = result;
    if (code === SERVICE_EXIT.stopped) {
      deps.log("stopped: the program exited normally");
      return SERVICE_EXIT.stopped;
    }
    if (code !== null && isPermanentServiceExit(code)) {
      // Without a marker the next logon starts it again, which only costs one attempt.
      try { deps.writeMarker(code); } catch { deps.log("could not record the stop"); }
      deps.log(`stopped: exit ${code}`);
      return permanent(code);
    }
    if (deps.now() - started >= SUPERVISOR_STABLE_MS) delay = SUPERVISOR_FIRST_DELAY_MS;
    deps.log(`restarting in ${Math.round(delay / 1000)} s after ${code === null ? `signal ${signal ?? "unknown"}` : `exit ${code}`}`);
    await deps.sleep(delay, deps.stop);
    delay = Math.min(delay * 2, SUPERVISOR_MAX_DELAY_MS);
  }
  deps.log("stopped by request");
  return SERVICE_EXIT.stopped;
}
