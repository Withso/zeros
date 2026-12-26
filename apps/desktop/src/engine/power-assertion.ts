// Keeps the computer awake until released, on external power only. The
// display may still sleep. Each platform's helper ends with this process, even
// after a crash: caffeinate watches its PID, the others read a pipe from it.
import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createPrivateDirectory } from "./env/private-directory";

export interface PowerAssertion {
  release(): void;
}

interface Deps {
  platform?: NodeJS.Platform;
  /** Linux's list of batteries and chargers. */
  supplies?: string;
  /** Linux's systemd-inhibit. */
  inhibitor?: string;
  /** How often Linux's power source is read. */
  pollMs?: number;
}

const POLL_MS = 30_000;
const UNAVAILABLE = "This computer may go to sleep while Zeros runs.";

// SetThreadExecutionState lasts as long as its thread, so one method sets it and waits.
const WINDOWS = `$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Utility; Add-Type -TypeDefinition ('using System; using System.Runtime.InteropServices;
public static class ZerosPower {
  [StructLayout(LayoutKind.Sequential)] struct Status { public byte Line, Flag, Percent, Saver; public int Life, FullLife; }
  [DllImport(#kernel32.dll#)] static extern uint SetThreadExecutionState(uint state);
  [DllImport(#kernel32.dll#)] static extern bool GetSystemPowerStatus(out Status status);
  public static int Hold(int wait) {
    var ended = Console.OpenStandardInput().ReadAsync(new byte[1], 0, 1);
    do {
      Status status;
      bool plugged = GetSystemPowerStatus(out status) && status.Line == 1;
      if (SetThreadExecutionState(plugged ? 0x80000001 : 0x80000000) == 0) return 1;
    } while (!ended.Wait(wait));
    return 0;
  }
}'.Replace('#', [string][char]34)); exit [ZerosPower]::Hold(${POLL_MS})`;

/** False while any of the computer's own batteries discharges or no charger is online; true with no battery. */
export function onExternalPower(supplies = "/sys/class/power_supply"): boolean {
  let names: string[];
  try { names = readdirSync(supplies); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  const read = (name: string, field: string) => {
    try { return readFileSync(path.join(supplies, name, field), "utf8").trim(); } catch { return ""; }
  };
  // A mouse or a phone reports its own battery with the scope Device.
  const own = names.filter(name => read(name, "scope") !== "Device");
  const batteries = own.filter(name => read(name, "type") === "Battery");
  if (!batteries.length) return true;
  if (batteries.some(name => read(name, "status") === "Discharging")) return false;
  const chargers = own.filter(name => !["Battery", "UPS"].includes(read(name, "type")));
  return !chargers.length || chargers.some(name => read(name, "online") === "1");
}

/** Holds the assertion until `release`. A platform or computer without one is logged, and serving continues. */
export function holdPower(log: (line: string) => void = console.warn, deps: Deps = {}): PowerAssertion {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") return holdLinux(log, deps);
  if (platform === "darwin")
    // -s applies only on external power.
    return hold("/usr/bin/caffeinate", ["-s", "-w", String(process.pid)], { PATH: "/usr/bin:/bin" }, () => log(UNAVAILABLE), "ignore");
  const windows = process.env.SystemRoot;
  if (platform === "win32" && windows && /^[a-z]:\\Windows$/i.test(windows)) {
    const bin = path.win32.join(windows, "System32");
    // PowerShell needs a folder for what it compiles from the text above.
    let temp: string;
    try { temp = createPrivateDirectory("zeros-power-"); } catch {
      log(UNAVAILABLE);
      return { release() {} };
    }
    return hold(path.win32.join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", WINDOWS],
      { SystemRoot: windows, WINDIR: windows, PATH: bin, TEMP: temp, TMP: temp }, () => log(UNAVAILABLE));
  }
  log(UNAVAILABLE);
  return { release() {} };
}

function hold(file: string, args: string[], env: NodeJS.ProcessEnv, ended: () => void, input: "pipe" | "ignore" = "pipe"): PowerAssertion {
  let child: ChildProcess;
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    ended();
  };
  try { child = spawn(file, args, { env, stdio: [input, "ignore", "ignore"], windowsHide: true }); } catch {
    end();
    return { release() {} };
  }
  child.once("error", end);
  child.once("exit", end);
  child.stdin?.on("error", () => { /* the helper already ended */ });
  // Never the reason this process stays running.
  child.unref();
  (child.stdin as { unref?(): void } | null)?.unref?.();
  return {
    release() {
      done = true;
      if (child.stdin) child.stdin.end();
      else child.kill();
    },
  };
}

/** logind's inhibitors ignore the power source, so this one is held only while the computer is plugged in. */
function holdLinux(log: (line: string) => void, deps: Deps): PowerAssertion {
  let held: PowerAssertion | undefined;
  // Outside a login session logind lets a user block only idle sleep.
  const kinds = ["sleep:idle", "idle"];
  const take = () => {
    held = hold(deps.inhibitor ?? "/usr/bin/systemd-inhibit",
      [`--what=${kinds[0]}`, "--mode=block", "--who=Zeros", "--why=Serving this computer's projects", "cat"], { PATH: "/usr/bin:/bin" }, () => {
        held = undefined;
        kinds.shift();
        if (kinds.length) return check();
        clearInterval(timer);
        log(UNAVAILABLE);
      });
  };
  const check = () => {
    const plugged = onExternalPower(deps.supplies);
    if (plugged && !held) take();
    else if (!plugged && held) {
      held.release();
      held = undefined;
    }
  };
  const timer = setInterval(check, deps.pollMs ?? POLL_MS);
  timer.unref();
  check();
  return {
    release() {
      clearInterval(timer);
      held?.release();
      held = undefined;
    },
  };
}
