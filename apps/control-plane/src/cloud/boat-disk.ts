// What the provider says of a machine's disk, and the two questions every place that stops or forks right after writing
// asks: "has this machine's restore settled" and "are its writes in the archive its stop made".
//
// Observed: the provider can report a failed snapshot attempt when a machine is stopped while one is in progress, most
// clearly seconds after the machine starts, before it reports hydrated; a fork of that machine then lacked the files
// written just before. So a stop waits until the machine is hydrated with no attempt in progress, and a failed attempt
// reported during the stop is never called a good archive (ready-copies and retention integration tests).
import type { BoatInspection, CloudV2Compute } from "./boat.js";
import { CLOUD_V2_HOME_PATH } from "./workspace-layout.js";

/** How long a build waits for its home folder to be the real one: minutes, longer on a busy machine. */
const HOME_DISK_SECONDS = 15 * 60;
/** Says once a second what lies under the home folder, until that is no FUSE file system, or the time is up. The same name
 * twice in a row: between the two there is a moment with neither in its place. */
export const homeDiskCommand = (home: string = CLOUD_V2_HOME_PATH, seconds: number = HOME_DISK_SECONDS) => `cd / && bash -c '
first= last=
while :; do
  now=$(stat -f -c %T -- "$1" 2>/dev/null); now=\${now// /_}; now=\${now:-unread}; first=\${first:-$now}
  case $now in
    fuse*|unread) ;;
    "$last") echo "zeros-home-disk real $first $now $SECONDS"; exit ;;
  esac
  [ "$SECONDS" -lt "$2" ] || { echo "zeros-home-disk loading $first $now $SECONDS"; exit; }
  last=$now
  sleep 1
done' zeros ${home} ${seconds}`;

/** Waits until a machine's home folder is the real one. Boat first shows it through a file system that loads it, then
 * puts the real folder in its place; whatever runs across that moment keeps the old one and may write its path, which no
 * later machine has, into what it installs. False when that is not known: the build goes on all the same, never failed by
 * this. `build` names it in the log line. */
export async function homeOnRealDisk(compute: Pick<CloudV2Compute, "execLong">, sandboxId: string, build: string,
  logger?: Pick<Console, "warn"> & Partial<Pick<Console, "info">>): Promise<boolean> {
  let unread = "";
  const answer = await compute.execLong(sandboxId, homeDiskCommand(), HOME_DISK_SECONDS + 60).catch((error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code;
    unread = typeof code === "string" ? code : "failed";
    return null;
  });
  const read = answer?.exitCode === 0 && !answer.timedOut
    ? /^zeros-home-disk (real|loading) ([\w/().-]{1,40}) ([\w/().-]{1,40}) (\d{1,5})$/m.exec(answer.stdout) : null;
  const real = read?.[1] === "real";
  const line = `[cloud-v2] home disk ${read ? `${read[1]} ${build} disk=${read[2]}>${read[3]} waited=${read[4]}s`
    : `unread ${build} code=${unread || (answer?.timedOut ? "timed_out" : `exit_${answer?.exitCode}`)}`}`;
  if (real) (logger?.info ?? logger?.warn)?.call(logger, line); else logger?.warn(line);
  return real;
}

/** How long to wait, and how to sleep. Reads are Boat inspect calls. */
export type BoatDiskWait = { sleep(ms: number): Promise<void>; reads?: number; intervalMs?: number;
  /** Where nobody waits (a build): how much longer than the reads to go on while Boat still restores, snapshots or
   * archives, which takes minutes after a heavy setup. Used up by every wait it is passed to, so it bounds them together.
   * Absent for a person's sleep, which never gets slower. */
  patience?: { leftMs: number };
  /** Every read, as it comes. */
  seen?(inspected: BoatInspection): void };
const SETTLE_READS = 30, SETTLE_INTERVAL_MS = 1_000;
const ARCHIVE_READS = 30, ARCHIVE_INTERVAL_MS = 2_000;
const PATIENT_INTERVAL_MS = 5_000;

/** Whether Boat said anything of this machine's disk. */
const known = (inspected: BoatInspection) => inspected.hydrated !== undefined && inspected.snapshotStatus !== undefined;

/** Whether a snapshot attempt is under way. One that is only queued counts where patience can wait for it. */
const attempting = (inspected: BoatInspection, wait: BoatDiskWait) =>
  inspected.snapshotStatus === "in_progress" || !!wait.patience && inspected.snapshotStatus === "queued";

/** Sleeps before another read: after one of the usual reads, then while patience lasts. False when both are used up. */
async function another(wait: BoatDiskWait, read: number, reads: number, intervalMs: number): Promise<boolean> {
  if (read < reads) { await wait.sleep(intervalMs); return true; }
  const ms = Math.min(PATIENT_INTERVAL_MS, wait.patience?.leftMs ?? 0);
  if (ms <= 0) return false;
  wait.patience!.leftMs -= ms;
  await wait.sleep(ms);
  return true;
}

/** Waits (bounded) until Boat reports the machine hydrated with no snapshot attempt in progress. "unknown" when Boat
 * does not report its disk; "timeout" when it never settled within the wait. */
export async function diskSettled(compute: Pick<CloudV2Compute, "inspect">, sandboxId: string, wait: BoatDiskWait): Promise<"settled" | "timeout" | "unknown"> {
  const reads = wait.reads ?? SETTLE_READS;
  for (let read = 1; ; read++) {
    const inspected = await compute.inspect(sandboxId);
    wait.seen?.(inspected);
    if (!known(inspected)) return "unknown";
    if (inspected.hydrated && !attempting(inspected, wait)) return "settled";
    if (!await another(wait, read, reads, wait.intervalMs ?? SETTLE_INTERVAL_MS)) return "timeout";
  }
}

/** A stop's outcome. `holds`: exactly one snapshot attempt began after the last read before the stop, it completed, and
 * none was reported failed (true); otherwise false; null when the provider does not report its disk. `failed`: an attempt
 * was in progress (or the machine not hydrated) when the wait before the stop gave up, or one was reported failed while
 * the machine archived. */
export type BoatStop = { stoppedAt: Date | null; holds: boolean | null; failed: boolean; attemptAt: Date | null; status: string | null;
  /** How many new snapshot attempts were seen after the stop: more than one means one began before the stop itself. */
  newAttempts: number };

/** Whether a stop's archive may lack the machine's last writes: an attempt reported failed, or one that began before the
 * stop itself (more than one new attempt seen). A quiet stop, or one the provider says nothing of, is not. */
export const archiveSuspect = (stopped: BoatStop) => stopped.failed || stopped.newAttempts > 1;

/** Reads right after a stop, a little apart: a failed attempt may be reported for well under a second. */
const STOP_FAST_READS = 10, STOP_FAST_INTERVAL_MS = 300;

/** Stops a machine so its archive holds what it was writing: waits (bounded) while it is not hydrated or a snapshot
 * attempt is in progress, stops it, then reads it until it is archived: at once and every 300 ms for the first seconds,
 * then at `archiveIntervalMs`. Attempt times are compared only with each other (the provider's clock, never ours): an
 * attempt that began after the last read before the stop but before the stop itself shows up as a second new attempt,
 * and is not trusted. Throws code provider_stop_incomplete when the machine is never reported archived, as an
 * unconfirmed stop always has. */
export async function stopKeepingWrites(compute: Pick<CloudV2Compute, "inspect" | "stop">, sandboxId: string, wait: BoatDiskWait & { archiveReads?: number;
  archiveIntervalMs?: number }): Promise<BoatStop> {
  // Before the stop: hydrated, with no attempt in progress, so the stop's own attempt is the one that saves the disk.
  let before: BoatInspection | null = null;
  const reads = wait.reads ?? SETTLE_READS;
  for (let read = 1; ; read++) {
    before = await compute.inspect(sandboxId);
    wait.seen?.(before);
    if (before.state !== "running" && before.state !== "idle") break;
    if (!attempting(before, wait) && before.hydrated !== false) break;
    if (!await another(wait, read, reads, wait.intervalMs ?? SETTLE_INTERVAL_MS)) break;
  }
  const live = before?.state === "running" || before?.state === "idle";
  const since = before?.snapshotAttemptAt?.getTime() ?? null;
  // Gave up waiting: the stop lands on an attempt in progress, or on a machine still being restored.
  let failed = live && (!!before && attempting(before, wait) || before?.hydrated === false);
  await compute.stop(sandboxId);
  const attempts = new Set<number>();
  const archiveReads = (wait.archiveReads ?? ARCHIVE_READS) + STOP_FAST_READS;
  for (let read = 1; ; read++) {
    const inspected = await compute.inspect(sandboxId);
    wait.seen?.(inspected);
    if (inspected.snapshotStatus === "failed") failed = true;
    const attemptAt = inspected.snapshotAttemptAt?.getTime();
    if (attemptAt !== undefined && (since === null || attemptAt > since)) attempts.add(attemptAt);
    const interval = read <= STOP_FAST_READS ? STOP_FAST_INTERVAL_MS : wait.archiveIntervalMs ?? ARCHIVE_INTERVAL_MS;
    if (inspected.state === "archived") {
      // Archived while its attempt is still running: only patience waits for how that ends.
      if (wait.patience && attempting(inspected, wait) && await another(wait, read, archiveReads, interval)) continue;
      const holds = !known(inspected) || !before || !known(before) ? null
        : !failed && attempts.size === 1 && inspected.snapshotStatus === "completed" && attemptAt !== undefined && attempts.has(attemptAt);
      return { stoppedAt: inspected.stoppedAt ?? null, holds, failed, attemptAt: inspected.snapshotAttemptAt ?? null, status: inspected.snapshotStatus ?? null,
        newAttempts: attempts.size };
    }
    // A stop whose save failed is refused: the machine runs on with its data, and Boat tries the save and the stop again
    // for some minutes. Only patience waits for how that ends, and such a stop is never one that holds.
    const refused = !!wait.patience && inspected.stop?.status === "failing";
    if (refused) failed = true;
    if (inspected.state !== "archiving" && !refused && !(wait.patience && inspected.stop?.status === "pending")
      || !await another(wait, read, archiveReads, interval)) break;
  }
  throw Object.assign(new Error("Boat has not stopped the VM"), { code: "provider_stop_incomplete" });
}
