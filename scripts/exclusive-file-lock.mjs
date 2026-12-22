// One exclusive lock file shared by the development launchers and the instance
// registry. Node built-ins only: storage:inventory runs without node_modules.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class LockBusyError extends Error {
  constructor(message) {
    super(message);
    this.code = "ELOCKBUSY";
  }
}

const activeLockTokens = new Set();

/** The text of a small private file, or null when it does not exist. Opening
 * never blocks (a FIFO in its place) and never follows a link; anything but a
 * regular file throws. */
export function readRegularFile(file) {
  return readRegularFileWithStat(file)?.raw ?? null;
}

/** readRegularFile, with the metadata of the same descriptor the text was read
 * from, so an age or inode never describes a different file. */
function readRegularFileWithStat(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error(`${file} is not a regular file`), { code: "ENOTREG" });
    return { raw: fs.readFileSync(fd, "utf8"), stat };
  } finally {
    fs.closeSync(fd);
  }
}

const LINUX_BOOT_ID = "/proc/sys/kernel/random/boot_id";
let machineBootCache;

/** This boot of the machine: Linux's boot_id, or macOS's boot session UUID. Null where there is none. */
function machineBoot() {
  if (machineBootCache !== undefined) return machineBootCache;
  machineBootCache = null;
  try {
    if (process.platform === "linux") machineBootCache = fs.readFileSync(LINUX_BOOT_ID, "utf8").trim() || null;
    else if (process.platform === "darwin")
      machineBootCache = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", timeout: 2000 }).trim() || null;
  } catch {
    machineBootCache = null;
  }
  return machineBootCache;
}

/** A Linux process's start time in clock ticks since boot (field 22 of /proc/<pid>/stat), or null. */
function linuxStartTicks(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** What identifies `pid`'s run beyond its number, as a lock records it for its owner. */
export function lockOwnerIdentity(pid = process.pid) {
  return { machineBoot: machineBoot(), started: linuxStartTicks(pid) };
}

/** Start times asked for recently, by PID: a waiter classifies the same owner many times a second. */
const startedAtCache = new Map();
const STARTED_AT_CACHE_MS = 5000;

/** When a live process started, in epoch ms, where that is cheap to ask; null otherwise. */
function processStartedAt(pid) {
  const cached = startedAtCache.get(pid);
  if (cached && Date.now() - cached.asked < STARTED_AT_CACHE_MS) return cached.at;
  const at = askStartedAt(pid);
  if (startedAtCache.size > 64) startedAtCache.clear();
  startedAtCache.set(pid, { at, asked: Date.now() });
  return at;
}

function askStartedAt(pid) {
  try {
    if (process.platform === "darwin") {
      const text = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: { LC_ALL: "C", PATH: "/usr/bin:/bin" } }).trim();
      const at = Date.parse(text);
      return Number.isFinite(at) ? at : null;
    }
    if (process.platform === "win32" && /^[a-z]:\\windows$/i.test(process.env.SystemRoot ?? "")) {
      const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const text = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`], { encoding: "utf8", timeout: 10_000, windowsHide: true }).trim();
      const at = Date.parse(text);
      return Number.isFinite(at) ? at : null;
    }
  } catch {
    // Unknown: the owner stays live.
  }
  return null;
}

/** Room for the wall clock being stepped, as it often is just after boot. */
const CLOCK_MARGIN_MS = 120_000;

/**
 * Whether the run a lock record names still exists. The PID alone is not
 * enough: after a power loss or a container restart the same number is
 * likely alive again as an unrelated process, or as this one. So a record
 * of another boot, or of a process that started after the record was
 * written, names a run that has ended. Anything unknown stays live, so a
 * second owner is never admitted.
 */
export function ownerAlive(owner) {
  const pid = owner?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return activeLockTokens.has(owner.token);
  if (!pidAlive(pid)) {
    // The number may next name another process, with another start time.
    startedAtCache.delete(pid);
    return false;
  }
  if ("machineBoot" in owner) {
    const boot = machineBoot();
    if (typeof owner.machineBoot === "string" && boot !== null && owner.machineBoot !== boot) return false;
    if (typeof owner.started === "string") {
      const live = linuxStartTicks(pid);
      if (live !== null) return live === owner.started;
    }
  } else if (Number.isFinite(owner.at) && owner.at < Date.now() - os.uptime() * 1000 - CLOCK_MARGIN_MS) {
    // Written before this boot by a build that recorded no identity.
    return false;
  }
  if (Number.isFinite(owner.at)) {
    const started = processStartedAt(pid);
    if (started !== null && started > owner.at + CLOCK_MARGIN_MS) return false;
  }
  return true;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM: a live process owned by someone else.
    return true;
  }
}

function readCommandLine(pid) {
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
}

/** Lock classification for a launcher whose command line contains any of
 * `markers`: a recycled PID (including after reboot) is not a launcher owner.
 * A live PID whose command line cannot be read stays live. */
export function launcherOwnerClassifier(markers, incompleteMessage, invalidMessage, { readCommand = readCommandLine } = {}) {
  const names = Array.isArray(markers) ? markers : [markers];
  return ({ owner }) => {
    if (!owner) throw new Error(incompleteMessage);
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error(invalidMessage);
    if (!ownerAlive(owner)) return "stale";
    let command;
    try {
      command = readCommand(owner.pid);
    } catch {
      return pidAlive(owner.pid) ? "live" : "stale";
    }
    return names.some((marker) => command.includes(marker)) ? "live" : "stale";
  };
}

/** Whether a write failed because the disk is full, over quota or read-only. */
export function diskRefused(error) {
  return ["ENOSPC", "EDQUOT", "EROFS"].includes(error?.code);
}

const CRASH_MARGIN_MS = 5_000;
const beforeBoot = stat => stat.mtimeMs < Date.now() - os.uptime() * 1000 - CRASH_MARGIN_MS;

/**
 * A file a power cut left without its content: nothing in it, or only the
 * zero bytes a journal puts in place of data that never reached the disk, and
 * last written before this boot. Whoever wrote it ended with that boot. A
 * live owner's file always reads back whole, and one written since the boot,
 * or on a clock that says so, stays unknown.
 */
function emptiedByPowerCut(raw, stat) {
  return /^\0*$/.test(raw) && beforeBoot(stat);
}

/** Whether `file` was last written before this boot, so no process of this boot wrote it. */
export function writtenBeforeBoot(file) {
  const held = readRegularFileWithStat(file);
  return held !== null && beforeBoot(held.stat);
}

/** Whether `file` is there and holds only what a power cut left of it. */
export function leftByPowerCut(file) {
  const held = readRegularFileWithStat(file);
  return held !== null && emptiedByPowerCut(held.raw, held.stat);
}

/** True while this process itself still holds `owner`'s lock. */
export function heldByThisProcess(owner) {
  return owner?.pid === process.pid && activeLockTokens.has(owner.token);
}

/**
 * Publish complete private JSON with link(2) so a reader never sees a partial
 * owner and a second owner can never overwrite the first. The content reaches
 * the disk before its name does, so a power cut leaves the lock whole or absent. `classify(snapshot)`
 * returns "live" or "stale" for the current holder (or throws). A stale holder
 * is retired under a per-generation recovery fence, so two recoverers cannot
 * both remove it and release never removes a replacement owner's record.
 */
export function acquireExclusiveLock({
  file,
  record = {},
  classify,
  busyMessage = "The lock is held by another process.",
  recoveryBusyMessage = "Lock recovery is already in progress; retry after it completes.",
  changedMessage = "The lock changed; retry.",
}) {
  const directory = path.dirname(file);
  const stem = path.basename(file, ".lock");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const body = JSON.stringify({ ...record, pid: process.pid, token, at: Date.now(), ...lockOwnerIdentity() });
  const read = () => {
    const held = readRegularFileWithStat(file);
    if (held === null) return null;
    let owner = null;
    try {
      owner = JSON.parse(held.raw);
    } catch {
      owner = null;
    }
    return { raw: held.raw, owner, stat: held.stat };
  };
  /** Puts this owner's complete record at `file` with `place`; false when that found the name taken. */
  const publish = place => {
    const temporary = path.join(directory, `${stem}-${token}.tmp`);
    let ownedTemporary = false;
    try {
      const writing = fs.openSync(temporary, "wx", 0o600);
      ownedTemporary = true;
      try {
        fs.writeFileSync(writing, body);
        fs.fsyncSync(writing);
      } finally {
        fs.closeSync(writing);
      }
      if (!place(temporary)) return false;
      activeLockTokens.add(token);
      return true;
    } finally {
      if (ownedTemporary) fs.rmSync(temporary, { force: true });
    }
  };
  const release = () => {
    try {
      if (read()?.owner?.token === token) fs.unlinkSync(file);
    } finally {
      activeLockTokens.delete(token);
    }
  };
  acquire: for (let attempt = 0; attempt < 3; attempt++) {
    if (publish(temporary => {
      try {
        fs.linkSync(temporary, file);
        return true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        return false;
      }
    })) return release;
    const snapshot = read();
    if (!snapshot) continue;
    const emptied = emptiedByPowerCut(snapshot.raw, snapshot.stat);
    if (!emptied && (heldByThisProcess(snapshot.owner) || classify(snapshot) !== "stale"))
      throw new LockBusyError(typeof busyMessage === "function" ? busyMessage(snapshot.owner) : busyMessage);
    const generation = createHash("sha256").update(snapshot.raw).digest("hex");
    const recovery = path.join(directory, `recovery-${generation}.lock`);
    let fd;
    for (let fenceAttempt = 0; fenceAttempt < 3; fenceAttempt++) {
      try {
        fd = fs.openSync(recovery, "wx", 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), ...lockOwnerIdentity() }));
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          // A fence whose recorded owner is alive is never abandoned. An
          // unusable fence (a link, not a regular file, unreadable) is never
          // read further or removed.
          let fence;
          try {
            fence = readRegularFileWithStat(recovery);
          } catch {
            break;
          }
          if (fence === null) continue;
          const abandoned = fence.stat;
          let fenceOwner = null;
          try {
            fenceOwner = JSON.parse(fence.raw) ?? null;
          } catch {
            fenceOwner = null;
          }
          if (Number.isSafeInteger(fenceOwner?.pid) && fenceOwner.pid > 0 ? ownerAlive(fenceOwner) : Date.now() - abandoned.mtimeMs <= 30_000) break;
          if (read()?.raw !== snapshot.raw) continue acquire;
          const current = fs.statSync(recovery);
          if (current.ino === abandoned.ino && current.mtimeMs === abandoned.mtimeMs)
            fs.unlinkSync(recovery);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    if (fd === undefined) throw new LockBusyError(recoveryBusyMessage);
    let replaced = false;
    try {
      // Retire only the stale generation inspected before taking the fence, and
      // take its place in the same step. In a gap another start could take the
      // lock without having seen the owner it follows.
      replaced = publish(temporary => {
        if (read()?.raw !== snapshot.raw) return false;
        try {
          fs.renameSync(temporary, file);
          return true;
        } catch (error) {
          // Windows can refuse to replace a file that another start is reading.
          if (!["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
          fs.unlinkSync(file);
          return false;
        }
      });
    } finally {
      const held = fs.fstatSync(fd);
      fs.closeSync(fd);
      try {
        if (fs.statSync(recovery).ino === held.ino) fs.unlinkSync(recovery);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (replaced) return release;
  }
  throw new Error(changedMessage);
}

/** Read a lock's owner without taking it: "absent", "live" or "unknown"
 * (unreadable is never proof that nobody holds it). */
export function lockOwnerState(file) {
  let held;
  try {
    held = readRegularFileWithStat(file);
  } catch {
    return "unknown";
  }
  if (held === null || emptiedByPowerCut(held.raw, held.stat)) return "absent";
  try {
    const owner = JSON.parse(held.raw);
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return "unknown";
    return ownerAlive(owner) ? "live" : "absent";
  } catch {
    return "unknown";
  }
}

const LAUNCHER_MARKERS = ["electron-local.mjs", "dev-environment/launcher.mjs", "electron-builder-run.mjs"];

/** Local, hosted Dev and internal packaging all overwrite dist-electron. */
export function acquireCheckoutLauncherLock(root, record = {}) {
  return acquireExclusiveLock({
    file: path.join(root, ".context", "zeros-local", "launcher.lock"),
    record,
    classify: launcherOwnerClassifier(
      LAUNCHER_MARKERS,
      "Zeros Local launcher lock is incomplete; stop Local before removing .context/zeros-local/launcher.lock.",
      "Invalid Zeros Local launcher lock.",
    ),
    busyMessage: "A Zeros launcher (electron:local or electron:alpha) is already running from this checkout. Stop it before launching again.",
    recoveryBusyMessage: "Zeros Local lock recovery is already in progress; retry after it completes.",
    changedMessage: "Zeros Local launcher lock changed; retry.",
  });
}

/** An identity lock for a launcher, recognised as live while either launcher
 * holds it. */
export function acquireLauncherLock(file, { record = {}, busyMessage }) {
  return acquireExclusiveLock({
    file,
    record,
    classify: launcherOwnerClassifier(LAUNCHER_MARKERS, `The launcher lock at ${file} is incomplete; stop that launcher before removing it.`, "Invalid launcher lock."),
    busyMessage,
    recoveryBusyMessage: "Lock recovery is already in progress; retry after it completes.",
    changedMessage: "The launcher lock changed; retry.",
  });
}
