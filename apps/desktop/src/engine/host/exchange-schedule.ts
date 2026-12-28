import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { exchangeList, waitingFile } from "../../../../../scripts/internal-release/exchange-files.mjs";
import { builtPlace } from "../../cli-place";
import type { HostUpdateDeps } from "./host-update";
import { candidate, interruptedExchange, stageExchange, stageInstallationFile } from "./installation-exchange";
import { hostProfileLayout } from "./profile";
import { acquireHostProfileLock, HostProfileBusyError } from "./profile-lock";
import { listing, type Fetch } from "./release-feed";
import { PENDING_UPDATE } from "./update-record";
import { UPDATE_REQUEST } from "./update-files";
import { readPrivateFile } from "./private-file";

const DAY = 24 * 3600_000, MINUTE = 60_000;
const report = () => console.error("The installation files could not be updated. Zeros will try again.");
const launchWorker = (node: string, program: string, verb: string) => {
  const child = spawn(node, ["--no-global-search-paths", program, verb], { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
  child.once("error", report);
  child.unref();
};

type Host = Pick<HostUpdateDeps, "installation" | "idle" | "quiet" | "managed">;

/** A released host has already been checked by the installation program.
 * Capture its pins at startup. A version without an exchange has no timer. */
export function startExchanges(host: Host, load?: () => Promise<Fetch>, launch = launchWorker): (() => void) | undefined {
  if (process.platform === "win32" || (!builtPlace && !load)) return;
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
          const start = readFileSync(join(root, "zeros"), "utf8");
          const recovery = interruptedExchange(start);
          if (!recovery) {
            const last = Number(readPrivateFile(root, slot, 64));
            const age = Date.now() - last;
            if (age >= 0 && age < DAY) { delay = DAY - age; return; }
            const policy = JSON.parse(readPrivateFile(root, "update-policy.json", 4096) ?? '{"enabled":true}');
            if (!policy.enabled || (policy.hourUTC !== undefined && policy.hourUTC !== new Date().getUTCHours()) ||
              Date.parse(policy.deferUntil) > Date.now()) return;
            delay = DAY;
            stageInstallationFile(root, "attempt", Buffer.from(String(Date.now())));
            const changed = await stageExchange(root, pins, release,
              load ?? (() => listing(new URL(builtPlace!.packages), AbortSignal.timeout(30 * MINUTE))));
            if (!changed) { unlinkSync(join(root, slot)); stopped = true; return; }
          }
          if (!await quiet()) return;
          const active = recovery && recovery.target !== version
            ? exchangeList(readFileSync(join(root, "build-" + recovery.target, "zeros.cjs")), process.platform) : pins;
          if (!active) return;
          const path = (name: string) => candidate(root, active.find(file => file.name === name)!);
          command = [path("node"), path("manager.cjs"), recovery ? "--finish-installation" : "--exchange-installation"];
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
