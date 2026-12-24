// The parts of a Zeros service that do not depend on what it runs: the
// supervisor lock that keeps one supervisor per service folder, the stop
// request a detached Windows supervisor polls for, and the supervisor
// process itself with its child, log and Windows handover. A host profile
// keeps these in its root; a Cloud mirror in its own service folder.
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { diskRefused, acquireExclusiveLock, LockBusyError, ownerAlive, pidAlive, readRegularFile } from "../../../../../scripts/exclusive-file-lock.mjs";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { SERVICE_EXIT } from "./service-exit";
import { serviceLog } from "./service-log";
import { readServiceMarker, writeServiceMarker } from "./service-marker";
import { superviseService, type ServiceChild } from "./service-supervisor";

/** Held by the running supervisor, so a second logon or a manual run cannot start a second one. */
export const SERVICE_LOCK_FILE = "service.lock";
/** Asks the supervisor whose lock token it names to stop; Windows gives no other way to reach a detached one. */
export const SERVICE_STOP_FILE = "service-stop";

export type SupervisorOwner = { pid: number; token: string };

/**
 * The running supervisor of the service kept in `dir`, from its lock, or
 * `null`. `kind` tells services apart; the record's `profileRoot` names the
 * folder, as host supervisors have always written it.
 */
export function runningSupervisor(dir: string, kind: string): SupervisorOwner | null {
  let owner: Record<string, unknown> | null;
  try { owner = JSON.parse(readRegularFile(path.join(dir, SERVICE_LOCK_FILE)) ?? "null"); } catch { return null; }
  if (!owner || owner.kind !== kind || owner.profileRoot !== dir || typeof owner.token !== "string" ||
      !Number.isSafeInteger(owner.pid)) return null;
  return ownerAlive(owner) ? { pid: owner.pid as number, token: owner.token } : null;
}

/** Takes the supervisor lock, or `null` while another supervisor holds it. */
function holdSupervisor(dir: string, kind: string): { token: string; release(): void } | null {
  let release: () => void;
  try {
    release = acquireExclusiveLock({
      file: path.join(dir, SERVICE_LOCK_FILE),
      record: { kind, profileRoot: dir },
      classify: ({ owner }) => {
        // Only a record of this folder's supervisor is retired when its run has ended.
        if (!owner || owner.kind !== kind || owner.profileRoot !== dir) return "live";
        return ownerAlive(owner) ? "live" : "stale";
      },
    });
  } catch (error) {
    if (error instanceof LockBusyError) return null;
    throw error;
  }
  const owner = runningSupervisor(dir, kind);
  if (!owner || owner.pid !== process.pid) {
    release();
    return null;
  }
  return { token: owner.token, release };
}

/**
 * Asks the running supervisor to stop, and waits until it has; `false` when
 * none runs. `drain` asks the child to end in order first, as its own stop
 * command would, so the supervisor then exits without restarting it.
 */
export async function stopRunningSupervisor(dir: string, kind: string, options: {
  drain?: () => Promise<unknown>; wait?: (ms: number) => Promise<void>; alive?: (pid: number) => boolean; what: string;
}): Promise<boolean> {
  const running = runningSupervisor(dir, kind);
  if (!running) return false;
  try { writePrivateFile(dir, SERVICE_STOP_FILE, running.token, { exclusive: false }); } catch (error) {
    // A full disk must not keep the owner from stopping it. The supervisor takes a signal as the same request.
    if (process.platform === "win32" || !diskRefused(error)) throw error;
    process.kill(running.pid, "SIGTERM");
  }
  await options.drain?.().catch(() => false);
  return waitForSupervisorExit(dir, kind, running, options);
}

/** Observes a normal host exit without sending an unconditional stop to a replacement. */
export async function waitForSupervisorExit(dir: string, kind: string, running: SupervisorOwner, options: {
  wait?: (ms: number) => Promise<void>; alive?: (pid: number) => boolean; what: string;
}): Promise<boolean> {
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let waited = 0; waited < 60_000; waited += 500) {
    // Released, and exited: a service manager that still saw it running would take a start for a running service.
    if (runningSupervisor(dir, kind)?.token !== running.token &&
        (running.pid === process.pid || !(options.alive ?? pidAlive)(running.pid))) return true;
    await wait(500);
  }
  throw new Error(`The ${options.what} did not stop within a minute. Check its service status.`);
}

export interface SupervisorRunDeps {
  /** Set on the supervisor Windows relaunches; the task's own process hands over to it. */
  detached?: boolean;
  platform?: NodeJS.Platform;
  spawn?: (file: string, args: string[], options: Parameters<typeof spawn>[2]) => ChildProcess;
  log?: (line: string) => void;
  /** How often the supervisor looks for a stop request. */
  pollMs?: number;
  /** How long a child may drain after a stop before it is ended. */
  drainMs?: number;
  /** Waits between restarts; resolves early once `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** What one service's supervisor runs. */
export interface SupervisedProgram {
  /** Keeps the lock, stop request, marker and log. */
  dir: string;
  kind: string;
  /** The child's log prefix and the system log's tag. */
  prefix: string;
  tag: string;
  /** What another supervisor already runs, for the log. */
  what: string;
  /** The supervisor's own arguments after the launcher, for the Windows handover, without `--detached`. */
  relaunch: string[];
  /** Whether the folder the child needs is present, as on a disk not yet mounted. */
  folderReady(): boolean;
  /** The settings: the marker's id and the child's program, arguments and folder; `null` when missing or unreadable. */
  load(): { id: string; node: string; args: string[]; cwd: string } | null;
  /** Asks a child to end in order; it is killed after the drain time. */
  drain(child: ChildProcess): void;
  /** Gives the child a pipe on stdin, which `drain` may close; ignored otherwise. */
  stdin?: "pipe";
  /** This supervisor now holds the lock, named by `token`; nothing has started yet. */
  locked?(token: string): void;
  /** A child was started. */
  spawned?(child: ChildProcess): void;
  /** Why a permanent exit stopped the service and what clears it, for the log. */
  stopped?(code: number): string | undefined;
  /** Each line the child prints, after it reached the log. */
  line?(text: string): void;
  /** The child exited, or never started. */
  ended?(): void;
}

/**
 * The supervisor the service manager runs. Never prompts. On Windows a task
 * that starts Node itself has a console, and closing it would end the child.
 * That process starts a detached copy without a window and exits.
 */
export async function runSupervisor(program: SupervisedProgram, deps: SupervisorRunDeps = {}): Promise<number> {
  const { dir, kind } = program;
  const log = deps.log ?? serviceLog(path.join(dir, "logs"), program.tag);
  const launch = deps.spawn ?? spawn;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" && !deps.detached) {
    try {
      const child = launch(process.execPath, [...process.execArgv, process.argv[1] ?? "", ...program.relaunch, "--detached"],
        { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      return SERVICE_EXIT.stopped;
    } catch (error) {
      log("supervisor could not start: " + (error instanceof Error ? error.name : "error"));
      return SERVICE_EXIT.failed;
    }
  }
  let held: ReturnType<typeof holdSupervisor> = null;
  const stop = new AbortController();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const abort = () => stop.abort();
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    for (const signal of signals) process.once(signal, abort);
    let config: ReturnType<SupervisedProgram["load"]> = null;
    const load = () => {
      try { config = program.load(); } catch { config = null; }
      return config;
    };
    return await superviseService({
      folderReady: program.folderReady,
      readMarker() {
        if (!load()) return program.folderReady() ? SERVICE_EXIT.usage : null;
        return readServiceMarker(dir, config!.id)?.code ?? null;
      },
      writeMarker(code) {
        if (!config) return;
        writeServiceMarker(dir, config.id, code);
        const reason = program.stopped?.(code);
        if (reason) log("stop reason: " + reason);
      },
      start(): ServiceChild {
        if (!held) {
          // Taken once the folder is there: the lock lives in it.
          held = holdSupervisor(dir, kind);
          if (!held) {
            log(`stopped: another supervisor is already running this ${program.what}`);
            return { exit: Promise.resolve({ code: SERVICE_EXIT.stopped, signal: null }), stop() {} };
          }
          const token = held.token;
          program.locked?.(token);
          // A request left for an earlier supervisor is not for this one.
          try { if (readPrivateFile(dir, SERVICE_STOP_FILE, 256) !== token) removePrivateFile(dir, SERVICE_STOP_FILE); } catch { /* checked again below */ }
          poll = setInterval(() => {
            try {
              if (readPrivateFile(dir, SERVICE_STOP_FILE, 256) === token) {
                removePrivateFile(dir, SERVICE_STOP_FILE);
                log("stop requested");
                stop.abort();
              }
            } catch { /* a damaged request is not one */ }
          }, deps.pollMs ?? 2000);
          poll.unref?.();
        }
        if (!config && !load()) {
          program.ended?.();
          return { exit: Promise.resolve({ code: SERVICE_EXIT.usage, signal: null }), stop() {} };
        }
        const { node, args, cwd } = config!;
        const child = launch(node, args, { cwd, stdio: [program.stdin ?? "ignore", "pipe", "pipe"], windowsHide: true });
        program.spawned?.(child);
        for (const stream of [child.stdout, child.stderr]) {
          if (stream) createInterface({ input: stream }).on("line", line => {
            log(program.prefix + line);
            program.line?.(line);
          });
        }
        log("started");
        const exit = new Promise<{ code: number | null; signal: string | null }>(resolve => {
          child.once("error", () => resolve({ code: SERVICE_EXIT.failed, signal: null }));
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        void exit.then(() => program.ended?.());
        return {
          exit,
          stop: () => {
            program.drain(child);
            const end = setTimeout(() => child.kill(), deps.drainMs ?? 30_000);
            void exit.then(() => clearTimeout(end));
          },
        };
      },
      log,
      sleep: deps.sleep ?? ((ms, signal) => new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
      })),
      now: Date.now,
      stop: stop.signal,
      permanentExit: platform === "linux" ? "code" : "zero",
    });
  } catch (error) {
    log("supervisor failed: " + (error instanceof Error ? error.name : "error"));
    return SERVICE_EXIT.failed;
  } finally {
    if (poll) clearInterval(poll);
    for (const signal of signals) process.off(signal, abort);
    const owned = held as ReturnType<typeof holdSupervisor>;
    if (owned) {
      // A stop that ended the child before the poll saw its request leaves it behind.
      try { if (readPrivateFile(dir, SERVICE_STOP_FILE, 256) === owned.token) removePrivateFile(dir, SERVICE_STOP_FILE); } catch { /* the next supervisor ignores it */ }
      owned.release();
    }
  }
}

/** Whether `dir` is a folder now. */
export function folderPresent(dir: string): boolean {
  try { return lstatSync(dir).isDirectory(); } catch { return false; }
}
