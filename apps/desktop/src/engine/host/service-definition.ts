// Per-user service definitions that start one supervisor at logon or boot:
// a launchd LaunchAgent, a systemd user unit and a Task Scheduler logon task.
// The supervisor (`host service run`, or a Cloud mirror's equivalent)
// retries transient failures itself, so each manager only restarts a
// supervisor that crashed, and never one that stopped permanently.
import path from "node:path";
import { PERMANENT_SERVICE_EXITS } from "./service-exit";

export interface ServiceSpec {
  /** Unique per service on this machine, e.g. `build.zeros.host.<profileId>`. */
  label: string;
  description: string;
  /** Absolute path of the Node executable. */
  program: string;
  /** Arguments after the program, starting with the launcher's absolute path. */
  args: readonly string[];
  workingDirectory: string;
  /** A private folder for what the manager itself captures, such as a crash's stderr. */
  logDirectory: string;
  /**
   * Folders that may sit on a disk mounted after boot. systemd waits for
   * their mounts; elsewhere the supervisor waits for the folder to appear.
   */
  mounts?: readonly string[];
  /** Runs once at sign-in or boot and once a night at this time, and ends by itself. Otherwise it is kept running. */
  nightly?: { hour: number; minute: number };
}

/** A control character could end a line of a definition and start another. */
const hasControl = (value: string) => [...value].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

export const hostServiceLabel = (profileId: string) => "build.zeros.host." + profileId;

export function hostServiceSpec(root: string, config: { profileId: string; node: string; launcher: string }): ServiceSpec {
  return {
    label: hostServiceLabel(config.profileId), description: "Zeros host",
    program: config.node, args: ["--no-global-search-paths", config.launcher, "host", "service", "run", "--profile", root],
    workingDirectory: root, logDirectory: path.join(root, "logs"),
    mounts: [root],
  };
}

/** Refuses values a definition cannot carry safely: relative paths, control characters, an unusual label. */
export function assertServiceSpec(spec: ServiceSpec, platform: NodeJS.Platform = process.platform): void {
  const abs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const plain = (value: string) => value.length > 0 && value.length <= 4096 && !hasControl(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(spec.label) || !plain(spec.description)) throw new Error("Invalid service definition.");
  for (const value of [spec.program, spec.workingDirectory, spec.logDirectory]) {
    if (!plain(value) || !abs(value)) throw new Error("Invalid service definition.");
  }
  if (spec.nightly && !(Number.isInteger(spec.nightly.hour) && spec.nightly.hour >= 0 && spec.nightly.hour < 24 &&
      Number.isInteger(spec.nightly.minute) && spec.nightly.minute >= 0 && spec.nightly.minute < 60)) throw new Error("Invalid service definition.");
  if (!spec.args.every(plain) || !(spec.mounts ?? []).every(value => plain(value) && abs(value))) throw new Error("Invalid service definition.");
}

const xml = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" })[c]!);

/**
 * `~/Library/LaunchAgents/<label>.plist`. KeepAlive restarts only an
 * unsuccessful exit. A stop leaves the host 45 seconds to drain, as systemd does.
 */
export function launchdPlist(spec: ServiceSpec): string {
  assertServiceSpec(spec, "darwin");
  const string = (value: string) => `<string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(spec.label)}
  <key>ProgramArguments</key>
  <array>
${[spec.program, ...spec.args].map(arg => "    " + string(arg)).join("\n")}
  </array>
  <key>WorkingDirectory</key>${string(spec.workingDirectory)}
  <key>RunAtLoad</key><true/>
${spec.nightly ? `  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${spec.nightly.hour}</integer>
    <key>Minute</key><integer>${spec.nightly.minute}</integer>
  </dict>
` : `  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>45</integer>
`}  <key>StandardOutPath</key>${string("/dev/null")}
  <key>StandardErrorPath</key>${string(path.posix.join(spec.logDirectory, "launchd-stderr.log"))}
</dict>
</plist>
`;
}

/** One systemd value: `%` and `$` are specifiers and variables there, so both are doubled. */
const systemdText = (value: string) => value.replaceAll("%", "%%").replaceAll("$", "$$$$");
const systemdArg = (value: string) => `"${systemdText(value).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
/** A path setting (WorkingDirectory=, RequiresMountsFor=) expands specifiers but no variables, so only `%` is doubled. */
const systemdPath = (value: string) => value.replaceAll("%", "%%");
/** One path of a space-separated list setting, quoted. */
const systemdPathArg = (value: string) => `"${systemdPath(value).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;

const two = (value: number) => String(value).padStart(2, "0");
/** `~/.config/systemd/user/<label>.timer`. Persistent runs a night that the computer slept through at its next chance. */
export function systemdTimer({ description, nightly }: ServiceSpec): string {
  if (!nightly) throw new Error("Invalid service definition.");
  return `[Unit]
Description=${systemdText(description)}

[Timer]
OnStartupSec=60
OnCalendar=*-*-* ${two(nightly.hour)}:${two(nightly.minute)}:00
Persistent=true

[Install]
WantedBy=timers.target
`;
}

/**
 * `~/.config/systemd/user/<label>.service`. A permanent exit is never
 * restarted; a crashed supervisor is, at most ten times in ten minutes.
 * systemd 249 has no RestartSteps, so the delay is fixed.
 */
export function systemdUnit(spec: ServiceSpec): string {
  assertServiceSpec(spec, "linux");
  return `[Unit]
Description=${systemdText(spec.description)}
After=network-online.target
${(spec.mounts ?? []).map(folder => `RequiresMountsFor=${systemdPathArg(folder)}\n`).join("")}StartLimitIntervalSec=600
StartLimitBurst=10

[Service]
Type=${spec.nightly ? "oneshot" : "exec"}
WorkingDirectory=${systemdPath(spec.workingDirectory)}
ExecStart=${[spec.program, ...spec.args].map(systemdArg).join(" ")}
${spec.nightly ? "TimeoutStartSec=infinity\n" : `Restart=on-failure
RestartSec=30
RestartPreventExitStatus=${PERMANENT_SERVICE_EXITS.join(" ")}
${spec.label.startsWith(hostServiceLabel("")) ? "OOMPolicy=continue\n" : ""}KillMode=mixed
TimeoutStopSec=45

[Install]
WantedBy=default.target
`}`;
}

/** Existing registrations must match the entire generated file, including its launcher and profile. */
export function previousHostUnit(spec: ServiceSpec): string {
  return systemdUnit(spec).replace("\nOOMPolicy=continue\n", "\n");
}

/** One argument as the Microsoft C runtime parses a command line back into argv. */
export function windowsArg(value: string): string {
  if (value && !/[\s"]/.test(value)) return value;
  let out = "\"";
  let slashes = 0;
  for (const c of value) {
    if (c === "\\") { slashes++; continue; }
    out += "\\".repeat(c === "\"" ? slashes * 2 + 1 : slashes) + c;
    slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + "\"";
}

/** Beside the Node of an installation on Windows: starts that Node without a window, and ends (windows-start.cs). */
export const WINDOWS_START = "zeros-start.exe";

/** A task shows the window of a program that has a console. Where the installation has the program for it, none opens; an older one keeps its start. */
export function withoutWindow(spec: ServiceSpec, exists: (file: string) => boolean): ServiceSpec {
  const start = path.win32.join(path.win32.dirname(spec.program), WINDOWS_START);
  return path.win32.basename(spec.program).toLowerCase() === "node.exe" && exists(start) ? { ...spec, program: start, args: [...spec.args, "--detached"] } : spec;
}

/** What such a task runs in the end, as a task of an older installation names it. */
export const withoutStart = (argv: string[]): string[] => path.win32.basename(argv[0] ?? "").toLowerCase() === WINDOWS_START && argv.at(-1) === "--detached"
  ? [path.win32.join(path.win32.dirname(argv[0]!), "node.exe"), ...argv.slice(1, -1)] : argv;

/**
 * A logon task for `user` (`DOMAIN\name`): limited rights and the logged-on
 * session's token, so no password is saved and DPAPI can open the user's
 * keys. One instance; no time limit; it keeps running on battery.
 */
export function windowsTaskXml(spec: ServiceSpec, user: string): string {
  assertServiceSpec(spec, "win32");
  if (!user || user.length > 256 || hasControl(user) || /[<>&"]/.test(user)) throw new Error("Invalid service definition.");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(spec.description)}</Description>
    <URI>\\${xml(spec.label)}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(user)}</UserId>
    </LogonTrigger>
${spec.nightly ? `    <CalendarTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>2026-01-01T${two(spec.nightly.hour)}:${two(spec.nightly.minute)}:00</StartBoundary>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
` : ""}  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(windowsArg(spec.program))}</Command>
      <Arguments>${xml(spec.args.map(windowsArg).join(" "))}</Arguments>
      <WorkingDirectory>${xml(spec.workingDirectory)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}
