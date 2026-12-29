import childProcess from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { exchangeList, waitingFile } from "../../../../../scripts/internal-release/exchange-files.mjs";
import { createHash } from "node:crypto";
import { systemdArg } from "./service-definition";
import { builtPlace } from "../../cli-place";
import type { HostUpdateDeps } from "./host-update";
import { candidate, interruptedExchange, prepareWindowsWorker, removeWindowsWorker, stageCopy, stageExchange, stageInstallationFile } from "./installation-exchange";
import { hostProfileLayout } from "./profile";
import { acquireHostProfileLock, HostProfileBusyError } from "./profile-lock";
import { listing, type Fetch } from "./release-feed";
import { PENDING_UPDATE } from "./update-record";
import type { ServiceInventoryDeps } from "./service-inventory";
import { automaticUpdatesOff, READY, UPDATE_REQUEST } from "./update-files";
import { readPrivateFile } from "./private-file";

const windows = process.platform === "win32";
const HOUR = 3600_000, DAY = 24 * HOUR, MINUTE = 60_000;
const report = () => console.error("The installation files could not be updated. Zeros will try again.");
/** How the worker starts, so that it outlasts the host that starts it. */
export function workerLaunch(platform: NodeJS.Platform, node: string, program: string, verb: string) {
  const root = dirname(program), args = ["--no-global-search-paths", program, verb], options = { detached: true, windowsHide: true };
  if (platform !== "linux") {
    // The supervisor reads the host's output until nobody holds it any more, and it runs from the Node that is to be replaced.
    return { file: node, args: platform === "win32" || verb === "--exchange-installation" ? [...args, "--supervise"] : args, options: { ...options, stdio: "ignore" as const } };
  }
  // A detached process is still in the host's systemd control group. Only
  // the short-lived systemd-run client may be killed when that group ends.
  const unit = "build.zeros.exchange." + createHash("sha256").update(root).digest("hex").slice(0, 16);
  const restore = [join(root, "node"), "--no-global-search-paths", join(root, waitingFile("restart-program")), "--restore-installation"];
  return { file: "/usr/bin/systemd-run", args: ["--user", "--collect", "--quiet", "--unit=" + unit,
    ...(verb === "--exchange-installation" ? ["--property=ExecStopPost=" + restore.map(systemdArg).join(" ")] : []),
    "--", node, ...args], options: { ...options, stdio: ["ignore", "ignore", "inherit"] as ["ignore", "ignore", "inherit"] } };
}
const launchWorker = (node: string, program: string, verb: string) => {
  const { file, args, options } = workerLaunch(process.platform, node, program, verb);
  const child = childProcess.spawn(file, args, options);
  child.once("error", report);
  child.once("exit", code => { if (code) report(); });
  child.unref();
};

type Host = Pick<HostUpdateDeps, "installation" | "idle" | "quiet" | "managed">;

/** A released host has already been checked by the installation program.
 * Capture its pins at startup. A version without an exchange has no timer. */
export function startExchanges(host: Host, load?: () => Promise<Fetch>, launch = launchWorker, inventory?: ServiceInventoryDeps): (() => void) | undefined {
  if (!builtPlace && !load) return;
  const { root, version } = host.installation, dir = join(root, "build-" + version);
  try {
    const pins = exchangeList(readFileSync(join(dir, "zeros.cjs")), process.platform);
    if (!pins) return;
    const release = readFileSync(join(dir, "release.json"));
    const slot = waitingFile("attempt");
    let timer: ReturnType<typeof setTimeout>, stopped = false;
    const schedule = (ms: number) => {
      if (!stopped) timer = setTimeout(() => void look(), ms).unref();
    };
    const quiet = async () => !stopped && host.managed() && host.idle() && await host.quiet?.() && !stopped;
    const look = async () => {
      let delay = MINUTE;
      try {
        if (!await quiet() || existsSync(join(root, PENDING_UPDATE)) || existsSync(join(root, UPDATE_REQUEST))) return;
        const lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, "update.lock") });
        let command: [string, string, string] | undefined;
        try {
          if (readdirSync(root).some(name => /^build-\d+$/.test(name) && Number(name.slice(6)) > version)) { stopped = true; return; }
          const start = readFileSync(join(root, windows ? "zeros.cmd" : "zeros"), "utf8");
          const recovery = interruptedExchange(start);
          if (windows && !recovery) removeWindowsWorker(root);
          const age = Date.now() - Number(readPrivateFile(root, slot, 64));
          if (age >= 0 && age < DAY) { delay = DAY - age; return; }
          if (!recovery) {
            if (existsSync(join(root, READY))) return;
            // Windows starts a program for each of these questions, so they aren't asked every minute.
            const policy = JSON.parse(readPrivateFile(root, "update-policy.json", 4096) ?? '{"enabled":true}'), now = Date.now();
            const deferred = Date.parse(policy.deferUntil) - now;
            if (deferred > 0) { delay = Math.min(deferred, HOUR); return; }
            if (policy.hourUTC !== undefined && policy.hourUTC !== new Date(now).getUTCHours()) { delay = HOUR - now % HOUR; return; }
            if (!policy.enabled || automaticUpdatesOff(root, inventory)) { delay = HOUR; return; }
          }
          delay = DAY;
          stageInstallationFile(root, "attempt", Buffer.from(String(Date.now())));
          if (!recovery) {
            const changed = await stageExchange(root, pins, release,
              load ?? (() => listing(new URL(builtPlace!.packages), AbortSignal.timeout(30 * MINUTE))));
            if (!changed) { unlinkSync(join(root, slot)); stopped = true; return; }
          }
          if (!await quiet()) return;
          const active = recovery && recovery.target !== version
            ? exchangeList(readFileSync(join(root, "build-" + recovery.target, "zeros.cjs")), process.platform) : pins;
          if (!active) return;
          const verb = recovery ? "--finish-installation" : "--exchange-installation";
          if (windows) command = [...prepareWindowsWorker(root, active), verb];
          else {
            const pin = (name: string) => active.find(file => file.name === name)!;
            // The original staging slot disappears in the middle of the exchange.
            if (!recovery && process.platform === "linux") stageCopy(root, pin("manager.cjs"), "restart-program");
            command = [candidate(root, pin("node")), candidate(root, pin("manager.cjs")), verb];
          }
        } finally { lock.release(); }
        // The worker takes the lock again and rechecks the installed version before stopping anything.
        if (command && !stopped) launch(...command);
      } catch (error) {
        if (!(error instanceof HostProfileBusyError)) report();
      } finally { schedule(delay); }
    };
    schedule(MINUTE);
    return () => { stopped = true; clearTimeout(timer); };
  } catch { report(); return; }
}
